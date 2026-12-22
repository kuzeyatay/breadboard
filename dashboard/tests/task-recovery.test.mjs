import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { taskRecoveryCheckpoint, taskFailureCanRecover, unresolvedTaskTools, recoveryToolFailure, MAX_TASK_RECOVERY_TURNS, recoveryOperation, readOnlyTaskTool } from '../src/lib/hermes/task-recovery-policy.ts';
import { agentLaunchContinuationMessage } from '../src/lib/hermes/agent-launch.ts';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'breadboard-task-recovery-'));

test('an optional metadata lookup that reports a missing file cannot resubmit a finished reply', () => {
  const toolName = 'terminal_execute_command';
  const prefix = "$p=Join-Path $env:APPDATA 'lecture.info.json'; if(Test-Path -LiteralPath $p){$j=Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json; $j | Select-Object uploader,upload_date,description | Format-List}else{";
  for (const [command, read] of [
    [prefix+"Write-Error 'Video metadata is not on this host'}", true],
    [prefix+"Write-Warning 'Missing metadata'}", true],
    [prefix+"Set-Content $p 'default'}", false],
    [prefix+"Write-Error 'File absent'}; upload-tool $p", false],
    [prefix+"Write-Output '"+'x'.repeat(540)+"'; upload-tool $p}", false],
    [prefix+"Write-Output '"+'x'.repeat(540)+"'}", true],
  ]) {
    const tool = { toolName, success:false, ...recoveryOperation(toolName, {args:{command}}), failure:{ message:'Tool failed.' } };
    assert.equal(readOnlyTaskTool(tool), read, command);
    const run = completedTextAnswer => taskRecoveryCheckpoint({status:'completed',tools:[tool],completedTextAnswer,turn:1});
    assert.equal(run(true).checkpoint?.code,read ? undefined : 'task_tool_failed',command);
    assert.equal(run(false).checkpoint?.code,'task_tool_failed');
  }
});
process.env.BREADBOARD_DATA_DIR = directory;
process.env.BREADBOARD_GOAL_HOME = path.join(directory, 'goals');
const {default: db} = await import('../src/lib/db.ts');
const {createConversation, reserveConversationTurn, completeAssistantMessage, failAssistantMessage, retryAssistantMessage} = await import('../src/lib/conversations/store.ts');
const {createRuntimeSession} = await import('../src/lib/hermes/runtime-store.ts');
const {beginRuntimeRun, finishRuntimeRun, getRuntimeRun, parseRuntimeRunDispatch} = await import('../src/lib/hermes/run-store.ts');
const {recordTaskRecoveryOutcome, taskRecoveryCurrent, prepareTaskRecovery, taskRecoveryForContinuation, continueTaskRecovery, cancelTaskRecovery} = await import('../src/lib/hermes/task-recovery.ts');
const {missingRunArtifact} = await import('../src/lib/hermes/artifact-completion.ts');
const {createArtifact, recordArtifactPipelineEvent} = await import('../src/lib/hermes/artifact-store.ts');
test.after(() => { db.close(); fs.rmSync(directory, {recursive:true, force:true}); });
db.prepare("INSERT INTO users(id,username,email,password_hash) VALUES(1,'test','recovery@example.test','x')").run();

function setup(failure = {code:'required_artifact_missing', message:'The PDF has not been published.'}) {
  const conversation = createConversation({userId:1, surface:'dashboard_terminal'});
  const session = createRuntimeSession({conversationId:conversation.id, surface:conversation.surface, userId:1,
    chatSessionId:null, agentName:'breadboard-assistant', clusterId:null, gardenId:null, pageSlug:null,
    workspaceKey:conversation.public_id, activeDirectory:directory, filesystemMode:'restricted'});
  const clientMessageId = `request-${conversation.id}`;
  const request = 'Create the PDF with the supplied data and verify it';
  reserveConversationTurn({conversation, clientMessageId, surface:conversation.surface, content:request,
    metadata:{attachments:[{type:'image', name:'reference.png', dataUrl:'data:image/png;base64,aGVsbG8='}]}});
  const run = beginRuntimeRun({runtimeSessionId:session.id, instruction:request, dispatch:{clientMessageId,
    modelIdentity:{modelID:'chosen-model'}, variant:'high',
    taskRecovery:{request, rootClientMessageId:clientMessageId, turn:0, superAgent:true, yoloMode:false, personalize:false}}});
  failAssistantMessage({conversationId:conversation.id, clientMessageId, status:'failed', error:failure.code});
  recordTaskRecoveryOutcome({runId:run.id, status:'failed', tools:[], failure});
  finishRuntimeRun(run.id,'error');
  return {conversation, session, run, clientMessageId};
}

test('persisted completed information answers end recovery but unfinished and failed tasks retain it', () => {
  for (const scenario of ['delivered-voice','pending-voice','failed-voice','delivered-typed']) {
    const conversation=createConversation({userId:1,surface:'dashboard_terminal'});
    const session=createRuntimeSession({conversationId:conversation.id,surface:conversation.surface,userId:1,
      chatSessionId:null,agentName:'breadboard-assistant',clusterId:null,gardenId:null,pageSlug:null,
      workspaceKey:conversation.public_id,activeDirectory:directory,filesystemMode:'restricted'});
    const id=`voice-case-${conversation.id}`;
    reserveConversationTurn({conversation,clientMessageId:id,surface:conversation.surface,content:'Find a verified answer.'});
    const run=beginRuntimeRun({runtimeSessionId:session.id,instruction:'Find a verified answer.',dispatch:{
      clientMessageId:id,voice:scenario!=='delivered-typed',
      taskRecovery:{request:'Find a verified answer.',rootClientMessageId:id,turn:0}}});
    if(scenario.startsWith('delivered'))completeAssistantMessage({conversationId:conversation.id,clientMessageId:id,content:'Here is the verified answer.'});
    const failure=scenario==='failed-voice'?{code:'required_artifact_missing',message:'The requested file is still missing.'}:undefined;
    if(failure)failAssistantMessage({conversationId:conversation.id,clientMessageId:id,status:'failed',error:failure.code});
    const outcome=recordTaskRecoveryOutcome({runId:run.id,status:failure?'failed':'idle',failure,
      tools:[{toolName:'weather_forecast',success:false,summary:'No match'},{toolName:'web_search',success:true}]});
    assert.equal(outcome.pending,!scenario.startsWith('delivered'),scenario);
    finishRuntimeRun(run.id,failure?'error':'completed');
  }
});

// Quartz sent a PDF page reference. The attachment probe failed, then the
// Garden reader found the figures and the assistant delivered the answer.
const pdfLookups = [
  {toolName:'garden_get_page',success:true},
  {toolName:'tool_search',success:true},
  {toolName:'tool_describe',success:true},
  {toolName:'attachment_image',success:false,failure:{message:'No attached images or extracted document figures are available.'}},
  {toolName:'garden_get_source_figure',success:true},
  {toolName:'garden_get_source_figure',success:true},
  {toolName:'garden_get_page',success:true},
];

test('Quartz PDF Explore keeps one turn after a failed image probe and a delivered answer', async () => {
  const {completionStopDecision}=await import('../src/lib/hermes/completion-audit.ts');
  const conversation=createConversation({userId:1,surface:'garden_chat'});
  const session=createRuntimeSession({conversationId:conversation.id,surface:conversation.surface,userId:1,
    chatSessionId:null,agentName:'breadboard-assistant',clusterId:null,gardenId:null,pageSlug:null,
    workspaceKey:conversation.public_id,activeDirectory:directory,filesystemMode:'restricted'});
  const clientMessageId='pdf-page-question';
  const request='How does Q = CV give the capacitor current?';
  const answer='For constant capacitance, differentiating charge gives i = C dV/dt.';
  reserveConversationTurn({conversation,clientMessageId,surface:conversation.surface,content:request,
    metadata:{gardenPreDispatch:true,attachments:[{type:'file',context:'pdf',name:'Notes.pdf',pdfPage:97}]}});
  const run=beginRuntimeRun({runtimeSessionId:session.id,instruction:request,dispatch:{clientMessageId,
    taskRecovery:{request,rootClientMessageId:clientMessageId,turn:0}}});
  completeAssistantMessage({conversationId:conversation.id,clientMessageId,content:answer,metadata:{calls:pdfLookups}});
  finishRuntimeRun(run.id,'completed');
  const outcome=recordTaskRecoveryOutcome({runId:run.id,status:'completed',tools:pdfLookups,artifacts:[]});
  assert.equal(outcome.pending,false, 'a failed image lookup must not resend a finished answer');
  assert.equal(outcome.completionAudit,undefined, 'no second model call even if the Stop hook was absent');
  assert.equal(prepareTaskRecovery(conversation.id,run.id),null);
  assert.equal(await continueTaskRecovery(conversation.id,run.id,async () => assert.fail('duplicate turn')),false);
  const stop=await completionStopDecision({userId:1,request,answer,earlier:[],tools:pdfLookups,
    call:async () => '{"status":"incomplete"}'});
  assert.equal(stop.verdict,'skipped');
});

test('PDF inspection is a lookup only and cannot mask unfinished work', () => {
  const input={status:'completed',turn:0,tools:pdfLookups};
  assert.deepEqual(taskRecoveryCheckpoint({...input,completedVoiceAnswer:true}),{});
  assert.equal(taskRecoveryCheckpoint(input).checkpoint?.code,'task_tool_failed');
  assert.equal(taskRecoveryCheckpoint({...input,status:'failed'}).checkpoint?.code,'runtime_interrupted');
  const tools=[...pdfLookups,{toolName:'office_export',success:false}];
  assert.equal(taskRecoveryCheckpoint({...input,completedTextAnswer:true,tools}).checkpoint?.code,'task_tool_failed');
});

test('a completed alternative cannot be sent again to obtain an unchanged grant or sealed workspace', () => {
  for (const [toolName,failure] of [
    ["mcp_call",{code:"mcp_connection_denied"}],
    ["mcp_call",{message:"That connection name is unavailable. Look up its exact slug with mcp-installer / list_installed."}],
    ["factcheck_run",{code:"factcheck_workspace_unavailable"}],
    ["factcheck_run",{message:"The fact-check tool could not prepare this conversation's workspace."}],
    ["chat_wait",{message:"The receiving chat needs user permission; open it to continue."}],
  ]) {
    const tools=[
      {toolName,success:false,failure},
      {toolName:"terminal_execute_command",success:false,failure:{message:"Tool failed"}},
      {toolName:"web_extract",success:true},
    ];
    const decision=taskRecoveryCheckpoint({status:"completed",tools,turn:0,completedTextAnswer:true});
    assert.deepEqual(decision,{stopped:"requires_user_or_external_change"},JSON.stringify(failure));
    if (failure.message) assert.equal(taskFailureCanRecover({code:"task_tool_failed",message:toolName+": "+failure.message}),false);
  }
  for (const toolName of ["mcp_call","factcheck_run","workspace_write","chat_wait"]) {
    const tools=[{toolName,success:false,failure:{message:"Temporary worker error 502"}},{toolName:"web_extract",success:true}];
    assert.equal(taskRecoveryCheckpoint({status:"completed",tools,turn:0,completedTextAnswer:true}).checkpoint?.code,"task_tool_failed");
  }
});

test('ordinary failed tasks persist recovery and retain their original request, model, attachments and permissions', () => {
  const s = setup();
  assert.equal(taskRecoveryCurrent(s.conversation.id,s.run.id), true);
  const input = prepareTaskRecovery(s.conversation.id,s.run.id);
  assert.equal(input.text, s.run.instruction);
  assert.equal(input.model, 'chosen-model');
  assert.equal(input.reasoningEffort, 'high');
  assert.equal(input.yoloMode,false);
  assert.equal(input.personalize,false);
  assert.equal(input.attachments[0].name,'reference.png');
  assert.match(input.surfaceContext.authorizedContext,/saved files, artifacts and existing command\/job handles/);
  assert.equal(input.internalAgentContinuation,true);
  assert.equal(parseRuntimeRunDispatch(getRuntimeRun(s.run.id)).taskRecovery.pending,true);
  assert.equal(recordTaskRecoveryOutcome({runId:s.run.id,status:'failed',tools:[],failure:{code:'duplicate'}}),null);
});

test('a completed request for missing browser context is retained without a new reasoning turn', () => {
  const s=setup();
  retryAssistantMessage(s.conversation.id,s.clientMessageId);
  completeAssistantMessage({conversationId:s.conversation.id,clientMessageId:s.clientMessageId,
    content:'Paste the passage here so I can explain it.'});
  db.prepare("UPDATE hermes_runs SET dispatch_json=json_set(dispatch_json, '$.taskRecovery', json(?)) WHERE id=?")
    .run(JSON.stringify({request:s.run.instruction,rootClientMessageId:s.clientMessageId,turn:0}),s.run.id);
  const outcome=recordTaskRecoveryOutcome({runId:s.run.id,status:'idle',tools:[{
    toolName:'browser_terminal',success:false,failure:{code:'browser_not_linked',message:'Page context unavailable'},
  }]});
  assert.equal(outcome.pending,false);
  assert.equal(outcome.stopped,'requires_user_or_external_change');
  assert.equal(prepareTaskRecovery(s.conversation.id,s.run.id),null);
  assert.deepEqual(db.prepare("SELECT status,content FROM conversation_messages WHERE conversation_id=? AND role='assistant'")
    .get(s.conversation.id),{status:'complete',content:'Paste the passage here so I can explain it.'});
});

test('an old queued browser-link recovery cannot replay after restart', () => {
  const s=setup();
  const checkpoint={code:'task_tool_failed',message:'browser_terminal: Send a message from the Terminal beside the browser page to connect it.',
    fingerprint:'saved-before-fix',progress:'[]',repeated:1,notBefore:0};
  db.prepare("UPDATE hermes_runs SET dispatch_json=json_set(dispatch_json, '$.taskRecovery', json(?)) WHERE id=?")
    .run(JSON.stringify({request:s.run.instruction,rootClientMessageId:s.clientMessageId,turn:0,pending:true,checkpoint}),s.run.id);
  assert.equal(taskRecoveryCurrent(s.conversation.id,s.run.id),false);
  assert.equal(prepareTaskRecovery(s.conversation.id,s.run.id),null);
});

test('a saved provider outage resumes without spending the task reasoning budget', () => {
  const s=setup({code:'hermes_turn_failed',message:'HTTP 502, Error response'});
  const state=parseRuntimeRunDispatch(getRuntimeRun(s.run.id)).taskRecovery;
  assert.equal(state.pending,true);assert.equal(state.sourceRepairId,undefined);
  assert.ok(state.checkpoint.providerWaitStartedAt);
  const continuation=taskRecoveryForContinuation(s.run.id);
  assert.equal(continuation.turn,state.turn);
  assert.equal(continuation.checkpoint.providerWaitStartedAt,state.checkpoint.providerWaitStartedAt);
  cancelTaskRecovery(s.conversation.id);
  assert.equal(prepareTaskRecovery(s.conversation.id,s.run.id),null);
});

test('recovery dispatch is claimed once, finishes the saved task and stops after verified success', async () => {
  const s = setup();
  let calls=0, release;
  const gate = new Promise(resolve => {release=resolve;});
  const file = path.join(directory,'delivered.txt');
  const dispatch = async input => {
    calls++;
    await gate;
    assert.equal(taskRecoveryCurrent(s.conversation.id,s.run.id,input.clientMessageId),true);
    reserveConversationTurn({conversation:s.conversation,clientMessageId:input.clientMessageId,surface:s.conversation.surface,
      content:input.text,metadata:{internalAgentContinuation:true}});
    const run = beginRuntimeRun({runtimeSessionId:s.session.id,instruction:input.text,dispatch:{clientMessageId:input.clientMessageId,
      taskRecovery:taskRecoveryForContinuation(s.run.id)}});
    fs.writeFileSync(file,'verified result');
    assert.equal(fs.readFileSync(file,'utf8'),'verified result');
    completeAssistantMessage({conversationId:s.conversation.id,clientMessageId:input.clientMessageId,content:'Delivered verified result.'});
    recordTaskRecoveryOutcome({runId:run.id,status:'idle',tools:[{toolName:'publish',success:true}]});
    finishRuntimeRun(run.id,'completed');
    return {accepted:true,run};
  };
  const first = continueTaskRecovery(s.conversation.id,s.run.id,dispatch);
  assert.equal(await continueTaskRecovery(s.conversation.id,s.run.id,dispatch),false);
  release();
  assert.equal(await first,true);
  assert.equal(calls,1);
  assert.equal(taskRecoveryCurrent(s.conversation.id,s.run.id),false);
  assert.equal(parseRuntimeRunDispatch(getRuntimeRun(s.run.id)).taskRecovery.pending,false);
});

test('Stop, new input, an archive and active delegated work prevent a queued recovery', () => {
  for (const action of ['stop','input','archive','worker']) {
    const s=setup();
    if(action==='stop') cancelTaskRecovery(s.conversation.id);
    if(action==='archive') db.prepare("UPDATE conversations SET archived_at=datetime('now') WHERE id=?").run(s.conversation.id);
    if(action==='input'||action==='worker') {
      reserveConversationTurn({conversation:s.conversation,clientMessageId:'new-message',surface:s.conversation.surface,content:'New work',
        metadata:action==='worker'?{internalAgentContinuation:true}:undefined});
      completeAssistantMessage({conversationId:s.conversation.id,clientMessageId:'new-message',content:'Working',
        metadata:action==='worker'?{externalAgentOutcome:'running'}:{}});
    }
    assert.equal(taskRecoveryCurrent(s.conversation.id,s.run.id),false,action);
    assert.equal(prepareTaskRecovery(s.conversation.id,s.run.id),null,action);
  }
});

test('permission and usage errors are never retried; an HTTP 500 or a missing deliverable is repairable', () => {
  for(const message of ['permission_denied','HTTP 401','BREADBOARD_RESOURCE_EXHAUSTED','cancelled by user','ENOSPC']) {
    assert.equal(taskFailureCanRecover({message}),false,message);
    const s=setup({message});
    assert.equal(taskRecoveryCurrent(s.conversation.id,s.run.id),false,message);
  }
  // A spent provider allowance is still not retried, but it is waited out:
  // the task stays queued until the reset (usage-limit-continuation.test.mjs).
  for(const message of ['HTTP 429','quota exhausted']) {
    assert.equal(taskFailureCanRecover({message}),false,message);
    const s=setup({message});
    const state=parseRuntimeRunDispatch(getRuntimeRun(s.run.id)).taskRecovery;
    assert.equal(state.checkpoint.code,'usage_limit_wait',message);
    assert.ok(state.checkpoint.notBefore-Date.now()>30*60_000,message);
    assert.equal(taskRecoveryCurrent(s.conversation.id,s.run.id),true,message);
    cancelTaskRecovery(s.conversation.id);
  }
  for(const code of ['required_artifact_missing','hermes_turn_failed','runtime_dispatch_failed','interactive_visualizer_failed'])
    assert.equal(taskFailureCanRecover({code,message:'HTTP 500'}),true);
});

test('a nested tool denial takes priority over a missing-artifact recovery', () => {
  const tool={toolName:'render',success:false,summary:'Render finished',details:{result:JSON.stringify({error:{code:'permission_denied',message:'Approval denied'}})}};
  const failure=recoveryToolFailure(tool);
  assert.equal(failure.code,'permission_denied');
  assert.equal(taskRecoveryCheckpoint({status:'failed',failure:{code:'required_artifact_missing'},tools:[{...tool,failure}],turn:0}).stopped,'requires_user_or_external_change');
});

test('an expired dispatch claim can resume a stranded automatic reservation', async () => {
  const s=setup();
  const clientMessageId=`recovery:${s.run.id}`;
  reserveConversationTurn({conversation:s.conversation,clientMessageId,surface:s.conversation.surface,content:s.run.instruction,
    metadata:{internalAgentContinuation:true}});
  db.prepare("UPDATE hermes_runs SET dispatch_json=json_set(dispatch_json,'$.taskRecovery.claim',json(?)) WHERE id=?")
    .run(JSON.stringify({id:'dead-worker',expiresAt:0}),s.run.id);
  let called=false;
  assert.equal(await continueTaskRecovery(s.conversation.id,s.run.id,async input=>{
    called=true;
    assert.equal(db.prepare("SELECT status FROM conversation_messages WHERE conversation_id=? AND client_message_id=? AND role='assistant'").get(s.conversation.id,clientMessageId).status,'failed');
    assert.equal(input.retry,true);
    return {accepted:false,clarified:true};
  }),true);
  assert.equal(called,true);
});

test('completion requires a published deliverable from this task, and can reuse verified progress across recovery or Goal turns', () => {
  const s=setup();
  const requirement={kind:'html',rendererId:'interactive-visualizer',sourceSkill:'interactive-visualizer-in-chat',
    readyEventType:'artifact.completed',previewRequired:true};
  const assistant=db.prepare("SELECT id FROM conversation_messages WHERE conversation_id=? AND client_message_id=? AND role='assistant'")
    .get(s.conversation.id,s.clientMessageId);
  const artifact=createArtifact({userId:1,runtimeSessionId:s.session.id,hermesSessionId:'test-session',
    conversationId:s.conversation.id,clusterId:null,runId:s.run.id,assistantMessageId:assistant.id,
    surface:s.conversation.surface,kind:requirement.kind,rendererId:requirement.rendererId,sourceSkill:requirement.sourceSkill,
    title:'Verified visualization',filename:'result.html',content:'{"plan":{"mode":"3d"}}',storageRoot:directory});
  const child=beginRuntimeRun({runtimeSessionId:s.session.id,instruction:s.run.instruction,
    dispatch:{clientMessageId:'recovery-artifact',requiredArtifacts:[requirement],taskRecovery:taskRecoveryForContinuation(s.run.id)}});
  assert.deepEqual(missingRunArtifact(child,s.conversation.id),requirement,'a draft is not a deliverable');
  db.prepare("UPDATE hermes_artifacts SET status='ready',preview_location='preview/index.html' WHERE id=?").run(artifact.id);
  assert.deepEqual(missingRunArtifact(child,s.conversation.id),requirement,'a ready row needs its publication event');
  recordArtifactPipelineEvent({artifact:{...artifact,status:'ready',preview_location:'preview/index.html'},
    runId:s.run.id,assistantMessageId:assistant.id,type:'artifact.completed',status:'ready',version:1,payload:{}});
  assert.equal(missingRunArtifact(child,s.conversation.id),null,'verified parent progress is retained');
  const goalChild={...child,dispatch_json:JSON.stringify({clientMessageId:'goal-child',requiredArtifacts:[requirement],
    goalMode:{enabled:true,previousRunIds:[s.run.id]}})};
  assert.equal(missingRunArtifact(goalChild,s.conversation.id),null);
  const unrelated={...child,dispatch_json:JSON.stringify({clientMessageId:'unrelated',requiredArtifacts:[requirement]})};
  assert.deepEqual(missingRunArtifact(unrelated,s.conversation.id),requirement,'another request cannot borrow the artifact');
  assert.deepEqual(missingRunArtifact(child,setup().conversation.id),requirement,'another conversation cannot borrow the artifact');
  db.prepare("UPDATE hermes_artifacts SET preview_location=NULL WHERE id=?").run(artifact.id);
  assert.deepEqual(missingRunArtifact(child,s.conversation.id),requirement,'lost preview invalidates completion');
  finishRuntimeRun(child.id,'completed');
});

test('failed dispatches get bounded recovery instead of silently dropping the task', async () => {
  const s=setup();
  const dispatch=async()=>{throw new Error('Gateway connection reset');};
  for(let i=0;i<3;i++) {
    await assert.rejects(continueTaskRecovery(s.conversation.id,s.run.id,dispatch),/connection reset/);
    assert.equal(taskRecoveryCurrent(s.conversation.id,s.run.id),i<2);
  }
  assert.equal(parseRuntimeRunDispatch(getRuntimeRun(s.run.id)).taskRecovery.stopped,'repeated_failure_without_progress');
});

test('three identical failures stop, while changed failures or published progress allow another attempt', () => {
  const input={status:'failed',failure:{code:'render_failed',message:'Missing font'},tools:[],turn:0,now:0};
  const first=taskRecoveryCheckpoint(input).checkpoint;
  const second=taskRecoveryCheckpoint({...input,turn:1,previous:first}).checkpoint;
  assert.equal(taskRecoveryCheckpoint({...input,turn:2,previous:second}).stopped,'repeated_failure_without_progress');
  assert.ok(taskRecoveryCheckpoint({...input,turn:2,previous:second,artifacts:['pdf:2']}).checkpoint);
  assert.ok(taskRecoveryCheckpoint({...input,turn:2,previous:second,failure:{code:'render_failed',message:'Layout overflow'}}).checkpoint);
  assert.equal(taskRecoveryCheckpoint({...input,turn:MAX_TASK_RECOVERY_TURNS}).stopped,'recovery_budget_exhausted');
});

test('an unresolved tool failure triggers verification, but a later success does not replay the task', () => {
  const tools=[{toolName:'render_pdf',success:false,summary:'Missing font'}];
  assert.ok(taskRecoveryCheckpoint({status:'idle',tools,turn:0}).checkpoint);
  tools.push({toolName:'render_pdf',success:true});
  assert.deepEqual(unresolvedTaskTools(tools),[]);
  assert.deepEqual(taskRecoveryCheckpoint({status:'idle',tools,turn:1}),{});
});

test('failed CAD and video delegates hand back for repair, while Stop and denial remain final', () => {
  for(const agentName of ['Parametric CAD','Video Use']) {
    const message=agentLaunchContinuationMessage({agentName,outcome:'failed',content:'Model request timed out'});
    assert.match(message,/continue the authorized work/);
    assert.doesNotMatch(message,/Do not relaunch it without being asked/);
  }
  for(const [outcome,content] of [['cancelled','stopped'],['failed','permission denied']]) {
    assert.match(agentLaunchContinuationMessage({agentName:'Parametric CAD',outcome,content}),/Do not relaunch it without being asked/);
  }
});

test('a recovery after a delivered answer is told to follow up, not repeat the answer', () => {
  const failed = setup();
  assert.doesNotMatch(prepareTaskRecovery(failed.conversation.id,failed.run.id).surfaceContext.authorizedContext,/stays visible/);
  const conversation=createConversation({userId:1,surface:'dashboard_terminal'});
  const session=createRuntimeSession({conversationId:conversation.id,surface:conversation.surface,userId:1,
    chatSessionId:null,agentName:'breadboard-assistant',clusterId:null,gardenId:null,pageSlug:null,
    workspaceKey:conversation.public_id,activeDirectory:directory,filesystemMode:'restricted'});
  const id=`delivered-${conversation.id}`;
  reserveConversationTurn({conversation,clientMessageId:id,surface:conversation.surface,content:'Make the slide.'});
  const run=beginRuntimeRun({runtimeSessionId:session.id,instruction:'Make the slide.',dispatch:{clientMessageId:id,
    taskRecovery:{request:'Make the slide.',rootClientMessageId:id,turn:0}}});
  completeAssistantMessage({conversationId:conversation.id,clientMessageId:id,content:'I could not save the slide.'});
  const outcome=recordTaskRecoveryOutcome({runId:run.id,status:'idle',
    tools:[{toolName:'office_run',success:false,failure:{code:'task_tool_failed',message:'Tool failed'}}]});
  assert.equal(outcome.pending,true);
  finishRuntimeRun(run.id,'completed');
  assert.match(prepareTaskRecovery(conversation.id,run.id).surfaceContext.authorizedContext,/delivered and stays visible to the person\. Do not repeat it/);
});

test('an orphaned pending reply left by a crash does not block recovery forever, a live one still does', () => {
  const s = setup();
  const strand = (updatedAt) => db.prepare(`UPDATE conversation_messages SET status='pending', updated_at=?
    WHERE conversation_id=? AND client_message_id=? AND role='assistant'`).run(updatedAt, s.conversation.id, s.clientMessageId);
  // Two months old, no run active: an orphan (five real chats held one).
  strand('2026-09-27 18:24:46');
  assert.equal(taskRecoveryCurrent(s.conversation.id, s.run.id), true);
  // Changed moments ago: dispatch or live progress may still own it.
  strand(new Date().toISOString().replace('T', ' ').slice(0, 19));
  assert.equal(taskRecoveryCurrent(s.conversation.id, s.run.id), false);
});

test('an interrupted turn that saved nothing is not sent to inspect files, and keeps its last plan', async () => {
  const { interruptedTurnNote } = await import('../src/lib/hermes/interrupted-turn.ts');
  const { recordAuditEvent } = await import('../src/lib/hermes/runtime-store.ts');
  const s = setup();
  db.prepare(`UPDATE conversation_messages SET metadata=json_set(COALESCE(metadata,'{}'), '$.progressNotes', json(?))
    WHERE conversation_id=? AND client_message_id=? AND role='assistant'`)
    .run(JSON.stringify(['I will test whether one deterministic generator covers the filters.']), s.conversation.id, s.clientMessageId);
  const run = getRuntimeRun(s.run.id);
  // P vs NP, 2026-11-26: a 26-minute reasoning turn cut off by a restart.
  const quiet = interruptedTurnNote(run, s.clientMessageId, s.conversation.id);
  assert.match(quiet, /nothing on disk to inspect and nothing is missing/);
  assert.match(quiet, /last stated plan was: "I will test whether one deterministic generator/);
  assert.equal(prepareTaskRecovery(s.conversation.id, s.run.id).surfaceContext.authorizedContext.includes('nothing on disk to inspect'), true);
  recordAuditEvent({ eventType: 'terminal.command_completed', runtimeSessionId: s.session.id, userId: 1,
    payload: { runId: s.run.id, exitCode: 0 } });
  assert.match(interruptedTurnNote(run, s.clientMessageId, s.conversation.id), /Inspect what it saved/);
});

test('a turn that only ran read-only commands is not sent to inspect saved files', async () => {
  const { interruptedTurnNote } = await import('../src/lib/hermes/interrupted-turn.ts');
  const { recordAuditEvent } = await import('../src/lib/hermes/runtime-store.ts');
  const s = setup();
  // 2026-12-16: five garden-note reads under YOLO looked like work to the retry.
  recordAuditEvent({ eventType: 'terminal.command_completed', runtimeSessionId: s.session.id, userId: 1,
    payload: { runId: s.run.id, category: 'approved', commandFamily: '$base', readOnly: true, exitCode: 0 } });
  assert.match(interruptedTurnNote(getRuntimeRun(s.run.id), s.clientMessageId, s.conversation.id), /nothing on disk to inspect/);
  recordAuditEvent({ eventType: 'terminal.command_completed', runtimeSessionId: s.session.id, userId: 1,
    payload: { runId: s.run.id, category: 'approved', commandFamily: 'Set-Content', readOnly: false, exitCode: 0 } });
  assert.match(interruptedTurnNote(getRuntimeRun(s.run.id), s.clientMessageId, s.conversation.id), /Inspect what it saved/);
  // The terminal route records the flag from the executor's own classification.
  const route = fs.readFileSync(new URL('../src/app/api/hermes/tools/terminal/route.ts', import.meta.url), 'utf8');
  assert.match(route, /readOnly: category === "inspect" \|\| category === "git_read" \|\| readOnlyTerminalCommand\(command\)/);
});

test('a turn cut off after drafting its answer hands the draft to the retry', async () => {
  const { interruptedTurnNote } = await import('../src/lib/hermes/interrupted-turn.ts');
  const s = setup();
  // 2026-12-16: a 5.6k-character answer drafted, then 25 minutes of checking, then a restart.
  const draft = 'A nerve ending can be the place where a spike arrives or where a sensory signal starts. '.repeat(30);
  db.prepare(`UPDATE conversation_messages SET metadata=json_set(COALESCE(metadata,'{}'), '$.progressNotes', json(?))
    WHERE conversation_id=? AND client_message_id=? AND role='assistant'`)
    .run(JSON.stringify(["I'll start with the endings that pass a signal on.", draft,
      "I'll check the named endings the list missed."]), s.conversation.id, s.clientMessageId);
  const note = interruptedTurnNote(getRuntimeRun(s.run.id), s.clientMessageId, s.conversation.id);
  assert.match(note, /last stated plan was: "I'll check the named endings the list missed\."/);
  assert.match(note, /already drafted this answer/);
  assert.ok(note.includes(draft.trim().slice(0, 200)), 'the draft itself is carried');
  // Short notes are plans, not drafts.
  db.prepare(`UPDATE conversation_messages SET metadata=json_set(metadata, '$.progressNotes', json(?))
    WHERE conversation_id=? AND client_message_id=? AND role='assistant'`)
    .run(JSON.stringify(['Reading sources.', 'Checking gaps.']), s.conversation.id, s.clientMessageId);
  assert.doesNotMatch(interruptedTurnNote(getRuntimeRun(s.run.id), s.clientMessageId, s.conversation.id), /drafted/);
});

test('a working turn whose answer gives up is continued; done, needs-user and lookup-only turns are not', async () => {
  const {runCompletionAudit} = await import('../src/lib/hermes/task-recovery.ts');
  const {taskNeedsCompletionAudit, incompleteTaskCheckpoint, MAX_INCOMPLETE_CONTINUATIONS} = await import('../src/lib/hermes/task-recovery-policy.ts');
  const {parseCompletionVerdict} = await import('../src/lib/hermes/completion-audit.ts');
  const giveUp = 'I confirmed the site processed the first section. The browser editing session expired before the remaining sections were submitted, and no new Word file was created.';
  const working = [{toolName:'delegate_task',success:true},{toolName:'breadboard_use',success:true,summary:'snapshot'}];
  const lookups = [{toolName:'web_search',success:true},{toolName:'terminal_execute_command',success:true,operation:'Get-Content notes.txt'}];
  assert.equal(taskNeedsCompletionAudit({status:'completed',completedTextAnswer:true,tools:working}),true);
  assert.equal(taskNeedsCompletionAudit({status:'completed',completedTextAnswer:true,tools:lookups}),false, 'Q&A and reads are never audited');
  assert.equal(taskNeedsCompletionAudit({status:'failed',failure:{code:'x'},completedTextAnswer:false,tools:working}),false);

  const runTurn = (answer, tools) => {
    const conversation=createConversation({userId:1,surface:'dashboard_terminal'});
    const session=createRuntimeSession({conversationId:conversation.id,surface:conversation.surface,userId:1,
      chatSessionId:null,agentName:'breadboard-assistant',clusterId:null,gardenId:null,pageSlug:null,
      workspaceKey:conversation.public_id,activeDirectory:directory,filesystemMode:'restricted'});
    const id=`audit-${conversation.id}`;
    const request='Paste each section of my Word document into the site and paste the outputs back into the document.';
    reserveConversationTurn({conversation,clientMessageId:id,surface:conversation.surface,content:request});
    const run=beginRuntimeRun({runtimeSessionId:session.id,instruction:request,dispatch:{clientMessageId:id,
      taskRecovery:{request,rootClientMessageId:id,turn:0}}});
    completeAssistantMessage({conversationId:conversation.id,clientMessageId:id,content:answer});
    const outcome=recordTaskRecoveryOutcome({runId:run.id,status:'idle',tools});
    finishRuntimeRun(run.id,'completed');
    return {conversation,run,outcome};
  };

  let seen;
  const incomplete = runTurn(giveUp, working);
  assert.equal(incomplete.outcome.pending,false);
  assert.equal(incomplete.outcome.completionAudit.state,'pending');
  const verdict = await runCompletionAudit(incomplete.conversation.id, incomplete.run.id, async (_system, user) => {
    seen = user;
    return '{"status":"incomplete","remaining":"Submit the remaining sections and write the outputs into the Word file."}';
  });
  assert.equal(verdict.status,'incomplete');
  assert.match(seen, /no new Word file was created/);
  const queued = parseRuntimeRunDispatch(getRuntimeRun(incomplete.run.id)).taskRecovery;
  assert.equal(queued.pending,true);
  assert.equal(queued.checkpoint.code,'task_incomplete');
  assert.equal(taskRecoveryCurrent(incomplete.conversation.id,incomplete.run.id),true);
  assert.match(prepareTaskRecovery(incomplete.conversation.id,incomplete.run.id).surfaceContext.authorizedContext,/Submit the remaining sections/);
  assert.equal(await runCompletionAudit(incomplete.conversation.id, incomplete.run.id, async () => { throw new Error('audited twice'); }), null);

  for (const [reply, label] of [['{"status":"done"}','done'],['{"status":"needs_user","remaining":"Sign in"}','needs user'],
    ['not json','unparseable'],[null,'empty']]) {
    const turn = runTurn(giveUp, working);
    await runCompletionAudit(turn.conversation.id, turn.run.id, async () => reply);
    const state = parseRuntimeRunDispatch(getRuntimeRun(turn.run.id)).taskRecovery;
    assert.equal(state.pending,false,label);
    assert.equal(taskRecoveryCurrent(turn.conversation.id,turn.run.id),false,label);
  }
  const failingAudit = runTurn(giveUp, working);
  await runCompletionAudit(failingAudit.conversation.id, failingAudit.run.id, async () => { throw new Error('provider down'); });
  assert.equal(parseRuntimeRunDispatch(getRuntimeRun(failingAudit.run.id)).taskRecovery.pending,false, 'an audit error never loops the chat');

  // Codex's rule: three consecutive incomplete turns, then the blocker stands.
  let previous;
  for (let i = 1; i <= MAX_INCOMPLETE_CONTINUATIONS; i++) {
    const step = incompleteTaskCheckpoint({verdict:{status:'incomplete',remaining:'Finish it.'},turn:i,previous});
    assert.equal(step.checkpoint.repeated,i);
    previous = step.checkpoint;
  }
  assert.equal(incompleteTaskCheckpoint({verdict:{status:'incomplete'},turn:4,previous}).stopped,'incomplete_after_continuations');
  assert.equal(incompleteTaskCheckpoint({verdict:{status:'incomplete'},turn:1,previous:{code:'task_tool_failed',repeated:2}}).checkpoint.repeated,1);
  assert.deepEqual(parseCompletionVerdict('Sure: {"status":"weird"}'),{status:'done'});
});

test('a tool that is still downloading is retried after a real wait, not seconds later', () => {
  const now = 1_000_000;
  const tools = [{ toolName: 'humanize_text', success: false,
    failure: { code: 'task_tool_failed', message: 'The local rewriting model is downloading (85% of 4.3 GB). Try again shortly.' } }];
  const waiting = taskRecoveryCheckpoint({ status: 'completed', tools, turn: 0, now }).checkpoint;
  assert.ok(waiting.notBefore - now >= 60_000, String(waiting.notBefore - now));
  const ordinary = taskRecoveryCheckpoint({ status: 'completed', turn: 0, now,
    tools: [{ toolName: 'office_export', success: false, failure: { code: 'task_tool_failed', message: 'Export failed: invalid path' } }] }).checkpoint;
  assert.ok(ordinary.notBefore - now < 5_000, String(ordinary.notBefore - now));
});

test('the completion audit treats swapping out a named tool as unfinished and knows the app tools', async () => {
  const { COMPLETION_AUDIT_SYSTEM } = await import('../src/lib/hermes/completion-audit.ts');
  assert.match(COMPLETION_AUDIT_SYSTEM, /named a specific tool, website, app or method and the assistant swapped in a different one/);
  assert.match(COMPLETION_AUDIT_SYSTEM, /breadboard_use drives the built-in browser/);
});

test('continuations that keep making progress are not stopped after three turns; a stuck one still is', async () => {
  const { incompleteTaskCheckpoint, MAX_INCOMPLETE_CONTINUATIONS } = await import('../src/lib/hermes/task-recovery-policy.ts');
  const verdict = { status: 'incomplete', remaining: 'Rewrite the section and test it until it passes.' };
  let previous;
  for (let turn = 0; turn < 6; turn++) {
    const step = incompleteTaskCheckpoint({ verdict, turn, previous, madeProgress: true });
    assert.ok(step.checkpoint, `productive turn ${turn} continues`);
    assert.match(step.checkpoint.message, /do not stop after one step/);
    previous = step.checkpoint;
  }
  previous = undefined;
  let stopped;
  for (let turn = 0; turn <= MAX_INCOMPLETE_CONTINUATIONS && !stopped; turn++) {
    const step = incompleteTaskCheckpoint({ verdict, turn, previous, madeProgress: false });
    previous = step.checkpoint; stopped = step.stopped;
  }
  assert.equal(stopped, 'incomplete_after_continuations');
});

test('the completion audit sees the start and end of a long answer, not only its tail', async () => {
  const { completionAuditPrompt, COMPLETION_AUDIT_SYSTEM } = await import('../src/lib/hermes/completion-audit.ts');
  const answer = `INTRO about sampling. ${'x'.repeat(30_000)} REFERENCES end.`;
  const prompt = completionAuditPrompt({ request: 'write an essay', answer, tools: [], earlier: ['earlier ask'] });
  assert.match(prompt, /INTRO about sampling/);
  assert.match(prompt, /REFERENCES end\./);
  assert.match(prompt, /characters of the answer omitted/);
  assert.match(prompt, /earlier ask/);
  assert.match(COMPLETION_AUDIT_SYSTEM, /middle omitted/);
  assert.ok(prompt.length < 14_000);
});

test('the Stop hook lets a full-length answer end the turn without asking the check', async () => {
  const { completionStopDecision, COMPLETE_ANSWER_CHARS } = await import('../src/lib/hermes/completion-audit.ts');
  let asked = false;
  const incomplete = async () => { asked = true; return '{"status":"incomplete","remaining":"Fact-check every claim."}'; };
  const essay = await completionStopDecision({ userId: 1, request: 'add the missing details to the essay',
    answer: 'A dog lies behind a fence. '.repeat(Math.ceil(COMPLETE_ANSWER_CHARS / 27)), earlier: [],
    tools: [{ toolName: 'factcheck_run', success: false, failure: { message: 'workspace 502' } }], call: incomplete });
  assert.equal(essay.decision, undefined);
  assert.equal(asked, false);
});

test('the Stop hook decision blocks an unfinished working turn and skips questions, voice and errors', async () => {
  const { completionStopDecision } = await import('../src/lib/hermes/completion-audit.ts');
  const work = [{ toolName: 'terminal', success: true, operation: 'python humanize2.py paste 2', summary: 'Pasted section 2' }];
  const incomplete = async () => '{"status":"incomplete","remaining":"Submit section 2 and save it to out.txt."}';
  const blocked = await completionStopDecision({ userId: 1, request: 'paste section 2 again', answer: 'Pasted section 2.',
    earlier: ['rewrite every section'], tools: work, call: incomplete });
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /Submit section 2/);
  assert.match(blocked.reason, /same turn/);
  assert.match(blocked.reason, /clarify tool/);
  const lookup = await completionStopDecision({ userId: 1, request: 'what is FIR', answer: 'A filter.', earlier: [],
    tools: [{ toolName: 'web_search', success: true }], call: incomplete });
  assert.equal(lookup.verdict, 'skipped');
  const ack = await completionStopDecision({ userId: 1, request: 'here you go', answer: "Thanks, I've received the document again.",
    earlier: ['humanize this report and send me the Word document'], tools: [], call: incomplete });
  assert.equal(ack.decision, 'block', 'a short no-tool reply inside a task is checked');
  const firstQuestion = await completionStopDecision({ userId: 1, request: 'hi', answer: 'Hello!', earlier: [], tools: [], call: incomplete });
  assert.equal(firstQuestion.verdict, 'skipped');
  assert.equal((await completionStopDecision({ userId: 1, request: 'x', answer: 'y', earlier: [], tools: work, skip: true, call: incomplete })).verdict, 'skipped');
  const needsUser = await completionStopDecision({ userId: 1, request: 'x', answer: 'captcha', earlier: [], tools: work,
    call: async () => '{"status":"needs_user"}' });
  assert.equal(needsUser.decision, undefined);
  const broken = await completionStopDecision({ userId: 1, request: 'x', answer: 'y', earlier: [], tools: work,
    call: async () => { throw new Error('down'); } });
  assert.equal(broken.decision, undefined);
});

test('a delivered answer is not re-run because a read named by its verb failed earlier in it', () => {
  // 2026-12-06: a finished 75k-character lecture essay was followed by a second,
  // unrequested recovery turn because these reads had failed along the way.
  const tools = [
    { toolName: 'garden_search', success: false, failure: { message: 'Semantic search worker disconnected.' } },
    { toolName: 'document_skill_read', success: false, failure: { message: 'No ready document skill named "lecture-1".' } },
    { toolName: 'workspace_list', success: false, failure: { message: 'Workspace reader worker disconnected.' } },
    { toolName: 'garden_get_source_excerpt', success: true },
  ];
  assert.deepEqual(taskRecoveryCheckpoint({ status: 'completed', tools, completedTextAnswer: true, turn: 1 }), {});
  // A failed write still keeps the job open, even with a read verb nearby.
  const write = [{ toolName: 'workspace_write', success: false, failure: { message: 'Workspace reader worker disconnected.' } }];
  assert.equal(taskRecoveryCheckpoint({ status: 'completed', tools: write, completedTextAnswer: true, turn: 1 }).checkpoint?.code, 'task_tool_failed');
  const mixed = [{ toolName: 'calendar_get_or_create_event', success: false, failure: { message: 'HTTP 500' } }];
  assert.equal(taskRecoveryCheckpoint({ status: 'completed', tools: mixed, completedTextAnswer: true, turn: 1 }).checkpoint?.code, 'task_tool_failed');
});
