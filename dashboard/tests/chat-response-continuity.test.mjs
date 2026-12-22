import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import ts from 'typescript';
import { supersededDelegationAssistantIndices, delegatedContinuationPreamble, continuedReplyParts, mergeReplyParts } from '../src/lib/hermes/super-agent-activity.ts';
import { taskRecoveryCheckpoint, taskFailureCanRecover } from '../src/lib/hermes/task-recovery-policy.ts';
import { indexCourseCorrections, isClarificationAnswerMessage } from '../src/lib/steered-response.ts';

// Execute the actual surface projections, not a test copy of the filter.
function transcriptProjection(surface, messages) {
  const file = surface === 'terminal' ? '../src/app/components/hermes/agent-runtime-panel.tsx'
    : surface === 'quartz' ? '../src/app/garden/garden-assistant.tsx'
    : '../src/app/gardens/[clusterSlug]/workspace-client.tsx';
  const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression;
  function visit(node) {
    if (surface === 'terminal' && ts.isVariableDeclaration(node) && node.name.getText(tree) === 'transcriptRows' &&
      node.initializer && ts.isCallExpression(node.initializer)) expression = node.initializer.arguments[0].getText(tree);
    if (surface === 'garden' && ts.isFunctionDeclaration(node) && node.name?.text === 'buildTranscriptRows') expression = node.getText(tree);
    if (surface === 'quartz' && ts.isFunctionDeclaration(node) && node.name?.text === 'visibleGardenChatMessages') expression = node.getText(tree);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(expression, `${surface} transcript projection exists`);
  const javascript = ts.transpileModule(`const projection = ${expression};`, {
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext},
  }).outputText;
  const scope = { messages, supersededDelegationAssistantIndices, continuedReplyParts, mergeReplyParts,
    supersededDelegationAssistants: supersededDelegationAssistantIndices(messages),
    inlinedCourseCorrections:{hiddenMessageIndices:new Set()},runInFlight:false,lastAssistantIndex:messages.length-1,
    indexCourseCorrections,isClarificationAnswerMessage,isSteerMessage:()=>false,externalAgentCardContent:message=>message.content };
  const rows = new Function(...Object.keys(scope), `${javascript}\nreturn projection(messages);`)(...Object.values(scope));
  return surface === 'quartz' ? rows.map(message => ({message,index:messages.indexOf(message)})) : rows;
}

for (const surface of ['terminal','garden','quartz']) test(`${surface} retains rendered answers through pending, successful and failed recovery and reload`, () => {
  const original={role:'assistant',content:'Paste the passage so I can explain its key ideas.',id:'original'};
  const base=[{role:'user',content:'Explain the passage.'},original];
  for(const reply of [{content:''},{content:'A follow-up explanation.'},{content:'Provider limit reached.',failed:true}]) {
    const messages=[...base,{role:'user',content:base[0].content,internalAgentContinuation:true},
      {role:'assistant',id:'recovery',internalAgentContinuation:true,...reply},
      {role:'user',content:base[0].content}];
    for(const restored of [messages,JSON.parse(JSON.stringify(messages))]) {
      const rows=transcriptProjection(surface,restored);
      assert.deepEqual(rows.map(row=>row.index),[0,1,3,4], 'only the internal request is hidden, even if the person repeats the question');
      assert.equal(rows[1].message.content,original.content);
      assert.equal(rows[2].message.content,reply.content);
    }
  }
});

test('completed answers survive an automatic recovery chain and reload', () => {
  const messages = [
    { role:'user', content:'Explain the passage I was reading.' },
    { role:'assistant', content:'Please paste the passage so I can explain it.' },
    { role:'user', content:'Explain the passage I was reading.', internalAgentContinuation:true },
    { role:'assistant', content:'The selected passage is still unavailable.', internalAgentContinuation:true },
    { role:'user', content:'Explain the passage I was reading.', internalAgentContinuation:true },
    { role:'assistant', content:'Here is a general explanation of the page.', internalAgentContinuation:true },
  ];
  for (const transcript of [messages.slice(0, 4), messages, JSON.parse(JSON.stringify(messages))]) {
    assert.deepEqual([...supersededDelegationAssistantIndices(transcript)], []);
    assert.equal(delegatedContinuationPreamble(transcript, transcript.length - 1), '');
  }
});

test('a pending continuation never removes a delivered answer', () => {
  for (const kind of ['recovery', 'goal', 'team', 'internal']) {
    const messages = [
      {role:'user',content:'A request'},
      {role:'assistant',content:'A completed answer with information the user has read.'},
      {role:'user',content:'Continue',clientMessageId:`${kind}:1`,internalAgentContinuation:true},
      {role:'assistant',content:'',internalAgentContinuation:true},
    ];
    assert.deepEqual([...supersededDelegationAssistantIndices(messages)], [], kind);
  }
});

test('a failed recovery preserves the earlier completed answer and its context', () => {
  const messages = [
    {role:'user',content:'Explain the code passage.'},
    {role:'assistant',content:'Paste the passage here so I can explain its key ideas.'},
    {role:'user',content:'Explain the code passage.',internalAgentContinuation:true},
    {role:'assistant',content:'The provider usage limit was reached.',failed:true,internalAgentContinuation:true},
  ];
  assert.deepEqual([...supersededDelegationAssistantIndices(messages)], []);
  assert.equal(delegatedContinuationPreamble(messages, 3), '');
});

test('only an explicit handoff is folded; its substantive synthesis survives later continuations', () => {
  const messages = [
    {role:'user',content:'Research this'},
    {role:'assistant',content:'Starting research.',delegatedAgentPreamble:'Starting research.'},
    {role:'user',content:'Worker result',internalAgentContinuation:true},
    {role:'assistant',content:'The evidence supports this conclusion.'},
    {role:'user',content:'Another update',internalAgentContinuation:true},
    {role:'assistant',content:'Additional evidence supports the earlier conclusion.'},
  ];
  assert.deepEqual([...supersededDelegationAssistantIndices(messages)], [1]);
  assert.equal(delegatedContinuationPreamble(messages, 3), 'Starting research.');
});

test('a finished typed answer is not restarted for unsuccessful evidence lookups', () => {
  for (const toolName of ['web_search','web_extract','garden_get_source_excerpt','browser_terminal','memory_query']) {
    for (const alternative of [[], [{toolName:'web_search',success:true}]]) {
      assert.deepEqual(taskRecoveryCheckpoint({status:'idle',turn:0,completedTextAnswer:true,
        tools:[{toolName,success:false,failure:{code:'not_found',message:'No matching evidence'}},...alternative]}), {}, toolName);
    }
  }
});

test('missing linked browser context requires user input rather than an automatic replay', () => {
  assert.equal(taskFailureCanRecover({code:'browser_not_linked',message:'Page context unavailable'}),false);
  assert.equal(taskFailureCanRecover({code:'task_tool_failed',message:'browser_terminal: Send a message from the Terminal beside the browser page to connect it.'}),false);
  assert.equal(taskFailureCanRecover({code:'browser_request_failed',message:'Temporary HTTP 503'}),true);
});

test('completed deliverables are not replayed for an incidental lookup failure', () => {
  for (const toolName of ['artifact_render','terminal_execute_command','skill_open','delegate_task']) {
    assert.deepEqual(taskRecoveryCheckpoint({status:'idle',turn:0,completedTextAnswer:true,tools:[
      {toolName:'web_search',success:false,summary:'No results'}, {toolName,success:true},
    ]}),{},toolName);
  }
});

test('failed and stopped rows are retained even when their body comes from an error renderer', () => {
  for(const state of [{failed:true},{interrupted:true}]) {
    const messages=[{role:'user',content:'A request'},{role:'assistant',content:'',...state},
      {role:'user',content:'Continue',internalAgentContinuation:true},{role:'assistant',content:'A later reply'}];
    assert.deepEqual([...supersededDelegationAssistantIndices(messages)],[]);
  }
});

test('unfinished runs, missing artifacts and failed writes retain real recovery', () => {
  const lookup={toolName:'web_search',success:false,summary:'Temporary failure'};
  assert.ok(taskRecoveryCheckpoint({status:'idle',turn:0,tools:[lookup]}).checkpoint);
  assert.ok(taskRecoveryCheckpoint({status:'failed',turn:0,completedTextAnswer:true,tools:[lookup],
    failure:{code:'required_artifact_missing',message:'Requested file is not ready'}}).checkpoint);
  for(const toolName of ['artifact_render','terminal_execute_command','delegate_task','unknown_tool']) {
    assert.ok(taskRecoveryCheckpoint({status:'idle',turn:0,completedTextAnswer:true,tools:[{...lookup,toolName}]}).checkpoint,toolName);
  }
  assert.equal(taskRecoveryCheckpoint({status:'cancelled',turn:0,completedTextAnswer:true,tools:[lookup]}).stopped,'cancelled');
});

test('completed lecture questions survive compound file probes, including a failed tail beyond the display limit', async () => {
  const { recoveryOperation, taskNeedsCompletionAudit } = await import('../src/lib/hermes/task-recovery-policy.ts');
  const probe = command => ({ toolName:'terminal_execute_command', success:false, summary:'Tool failed',
    ...recoveryOperation('terminal_execute_command', { args:{command} }) });
  const search = String.raw`cd "$env:APPDATA\quiz\sources"; rg -i -g '*lecture*' "X|Y" --max-columns 190 |where {$_ -notmatch "a" -or $_ -match "b"} |select -first 12; rg -i "X" *slides*md`;
  const findFile = String.raw`$name = '${'a'.repeat(220)}.pdf'; $folder = 'C:\course'; $paths = @((Join-Path $PWD.Path $name), (Join-Path $folder ("files/" + $name)), (Join-Path $folder ("notes/" + $name))); "Checking"; $found = foreach ($p in $paths) { if (Test-Path -LiteralPath $p -PathType Leaf -ErrorAction Stop) { Get-Item -LiteralPath $p -ErrorAction Stop | Select-Object Name, FullName, Length } }; if ($found) { $found | ConvertTo-Json -Compress }`;
  const inputs = command => ({status:'idle', completedTextAnswer:true, turn:0, tools:[
    {toolName:'garden_get_source_excerpt',success:true},probe(command),
  ]});
  assert.equal(probe(findFile).operation.length,500);
  for (const command of [search, findFile, 'cd notes; ls *.md |%{$_.BaseName+" "+$_.Length}; rg -in -g "*.md" "a|b" |select -first 35']) {
    assert.deepEqual(taskRecoveryCheckpoint(inputs(command)), {}, command);
    assert.equal(taskNeedsCompletionAudit(inputs(command)), false, command);
    assert.ok(taskRecoveryCheckpoint({...inputs(command),completedTextAnswer:false}).checkpoint);
  }
  for (const suffix of ['; Set-Content a.md x','; & updater.exe','; npm run build',' > result.md','; Get-Content "$(Invoke-Job)"']) {
    const mixed=inputs(findFile+suffix);
    assert.ok(taskRecoveryCheckpoint(mixed).checkpoint,suffix);
    assert.equal(taskNeedsCompletionAudit(mixed),true);
  }
});

test('a delivered artifact made after a failed write is not replayed as a second answer', () => {
  const failed = {toolName:'office_run',success:false,failure:{code:'task_tool_failed',message:'Tool failed'}};
  const exported = {toolName:'office_export',success:true};
  assert.deepEqual(taskRecoveryCheckpoint({status:'idle',turn:0,completedTextAnswer:true,
    tools:[{toolName:'office_run',success:true},failed,failed,exported],artifacts:['art_1:1']}),{});
  // No artifact, or nothing succeeded after the failure: still unfinished.
  assert.ok(taskRecoveryCheckpoint({status:'idle',turn:0,completedTextAnswer:true,tools:[failed,exported]}).checkpoint);
  assert.ok(taskRecoveryCheckpoint({status:'idle',turn:0,completedTextAnswer:true,tools:[exported,failed],artifacts:['art_1:1']}).checkpoint);
});

test("a delivered answer is not re-run for a failed read, and a retry hides every failed try it fixed", async () => {
  const { readOnlyTaskTool } = await import('../src/lib/hermes/task-recovery-policy.ts');
  const failedRead = { toolName: 'terminal_execute_command', success: false, summary: 'Get-Content',
    failure: { code: 'task_tool_failed', message: 'Get-Content' } };
  // arXiv briefing, 2026-11-26: one failed Get-Content among 84 calls re-ran
  // the finished briefing, replaced it and notified a second time.
  assert.deepEqual(taskRecoveryCheckpoint({ status: 'completed', completedTextAnswer: true, turn: 1,
    tools: [{ toolName: 'web_search', success: true }, failedRead] }), {});
  for (const summary of ['Get-Content notes.md', 'git status', 'Select-String -Path x -Pattern y']) {
    assert.equal(readOnlyTaskTool({ toolName: 'terminal_execute_command', summary }), true, summary);
  }
  for (const summary of ['Get-Content a > b', 'Remove-Item out.docx', 'npm run build', '']) {
    assert.equal(readOnlyTaskTool({ toolName: 'terminal_execute_command', summary }), false, summary);
  }
  // PDF answer, 2026-12-04: a failed environment probe that starts with an
  // assignment re-ran the delivered answer as a second, unrequested turn.
  const probe = '$c=Get-Command python,pdftotext,curl.exe -ErrorAction SilentlyContinue; $c | Select-Object Name,Source; python -m pip show pypdf PyMuPDF pdfplumber requests';
  assert.equal(readOnlyTaskTool({ toolName: 'terminal_execute_command', operation: probe, summary: 'Tool failed' }), true);
  assert.deepEqual(taskRecoveryCheckpoint({ status: 'completed', completedTextAnswer: true, turn: 0,
    tools: [{ toolName: 'terminal_execute_command', success: false, operation: probe,
      failure: { code: 'task_tool_failed', message: 'Tool failed' } }] }), {});
  for (const operation of ['node --version', 'Get-ChildItem x 2>$null', 'git status && git log -1', 'pip list | findstr pypdf']) {
    assert.equal(readOnlyTaskTool({ toolName: 'terminal_execute_command', operation }), true, operation);
  }
  // One write anywhere in the command keeps recovery.
  for (const operation of ['$c=Get-Command python; pip install pypdf', 'Get-Content a | Set-Content b',
    '$x = npm run build', 'git status; npm version patch', 'Get-Content run.ps1 | iex', 'Get-Content a > b']) {
    assert.equal(readOnlyTaskTool({ toolName: 'terminal_execute_command', operation }), false, operation);
  }
  assert.equal(readOnlyTaskTool({ toolName: 'computer_use', summary: 'list_windows failed' }), true);
  assert.equal(readOnlyTaskTool({ toolName: 'computer_use', summary: 'click 3' }), false);
  // A failed write still keeps its recovery after an answer.
  assert.ok(taskRecoveryCheckpoint({ status: 'completed', completedTextAnswer: true, turn: 1,
    tools: [{ toolName: 'terminal_execute_command', success: false, summary: 'Set-Content out.md x',
      failure: { code: 'task_tool_failed', message: 'Set-Content' } }] }).checkpoint);

  // Retrying cannot turn a refusal into consent or grant a tool.
  assert.equal(taskFailureCanRecover({ message: 'BLOCKED: Action timed out without user response. The user has NOT consented to this action. Do NOT retry it' }), false);
  assert.equal(taskFailureCanRecover({ message: 'Bot memory is not authorized for this turn.' }), false);
  assert.equal(taskFailureCanRecover({ message: 'That connection was not selected for this turn.' }), false);
  assert.equal(taskFailureCanRecover({ message: 'Breadboard tool service is unavailable: timed out' }), true);

  const user = (cid, internal) => ({ role: 'user', content: 'Prepare a daily AI paper briefing', clientMessageId: cid, internalAgentContinuation: internal });
  const answer = (cid, content, failed) => ({ role: 'assistant', content, clientMessageId: cid, failed });
  const chain = [user('schedule-6', false), answer('schedule-6', '', true),
    user('recovery:r1', true), answer('recovery:r1', '', true),
    user('recovery:r2', true), answer('recovery:r2', '# Daily AI paper briefing', false)];
  assert.deepEqual([...supersededDelegationAssistantIndices(chain)].sort(), [1, 3]);
  // A failed retry still leaves the earlier answer on screen.
  assert.deepEqual([...supersededDelegationAssistantIndices([user('q', false), answer('q', 'full answer', false),
    user('recovery:r1', true), answer('recovery:r1', '', true)])], []);
});

test("read-only detection uses the call's own action, not only its display summary", async () => {
  const { readOnlyTaskTool, toolOperation } = await import('../src/lib/hermes/task-recovery-policy.ts');
  assert.equal(toolOperation({ args: { action: 'list_windows' } }), 'list_windows');
  assert.equal(toolOperation({ args: { command: 'Get-Content notes.md' } }), 'Get-Content notes.md');
  assert.equal(toolOperation({ args: {} }), undefined);
  // The summary is the error text; the operation says what was attempted.
  assert.equal(readOnlyTaskTool({ toolName: 'terminal_execute_command', operation: 'Get-Content a.md', summary: 'Access is denied' }), true);
  assert.equal(readOnlyTaskTool({ toolName: 'terminal_execute_command', operation: 'Set-Content a.md x', summary: 'Get-Content' }), false);
  // computer_use errors lead with the action that failed.
  const ended = 'list_windows failed: cua-driver list_windows failed: this session has ended; call start_session explicitly';
  assert.equal(readOnlyTaskTool({ toolName: 'computer_use', failure: { message: ended } }), true);
  assert.equal(readOnlyTaskTool({ toolName: 'computer_use', failure: { message: 'Background delivery is not available (key_combo)' } }), false);
  // Naming a path or value before reading it is still only a read (2026-12-16:
  // `$base = ...; Get-Content` made a question into "work" the completion check blocked).
  const terminal = operation => readOnlyTaskTool({ toolName: 'terminal_execute_command', operation });
  assert.equal(terminal("$base = 'C:\\garden\\neuro'; Get-ChildItem $base -Recurse -Filter *.md | Select-Object -First 20"), true);
  assert.equal(terminal("$p = Join-Path $base 'brain-2.md'; Get-Content $p -TotalCount 80"), true);
  assert.equal(terminal("$files = @('a.md', 'b.md'); foreach ($f in $files) { Get-Content $f | Select-String 'nerve' }"), true);
  assert.equal(terminal("[System.IO.File]::ReadAllText('C:\\notes\\a.md')"), true);
  assert.equal(terminal("Get-ChildItem *.md | ForEach-Object { Select-String -Path $_ -Pattern 'synapse' }"), true);
  // A loop or an assignment that does something is still work.
  assert.equal(terminal("Get-ChildItem *.tmp | ForEach-Object { Remove-Item $_ }"), false);
  assert.equal(terminal("Get-ChildItem *.wav | % { & ffmpeg -i $_ out.mp3 }"), false);
  assert.equal(terminal("$r = Invoke-WebRequest https://example.test"), false);
  assert.equal(terminal("$p = 'a.md'; Set-Content $p 'x'"), false);
  // A real action that failed after an answer still gets its recovery (office_run made the slide on retry).
  assert.ok(taskRecoveryCheckpoint({ status: 'completed', completedTextAnswer: true, turn: 1,
    tools: [{ toolName: 'office_run', success: false, failure: { code: 'task_tool_failed', message: 'Tool failed' } }] }).checkpoint);
});

test("a failed retry shows one failure for the request, and never hides a delivered answer", () => {
  const user = (cid, internal) => ({ role: 'user', content: 'Check my inbox', clientMessageId: cid, internalAgentContinuation: internal });
  const answer = (cid, content, failed) => ({ role: 'assistant', content, clientMessageId: cid, failed });
  assert.deepEqual([...supersededDelegationAssistantIndices([user('q', false), answer('q', '', true),
    user('recovery:r1', true), answer('recovery:r1', 'The action was not approved.', true)])], [1]);
  assert.deepEqual([...supersededDelegationAssistantIndices([user('q', false), answer('q', 'Here is your inbox.', false),
    user('recovery:r1', true), answer('recovery:r1', 'Could not save.', true)])], []);
});

test('a task-recovery continuation reads as one reply with a single action row', async () => {
  const { continuedAssistantIndices } = await import('../src/lib/hermes/super-agent-activity.ts');
  const user = (cid, internal, content = 'use CleverHumanizer until everything passes') =>
    ({ role: 'user', content, clientMessageId: cid, internalAgentContinuation: internal });
  const answer = (cid, content, extra = {}) => ({ role: 'assistant', content, clientMessageId: cid, ...extra });
  const chain = [user('q1', false), answer('q1', 'I submitted the first paragraph.'),
    user('recovery:r1', true), answer('recovery:r1', 'I tried the detector on that paragraph.'),
    user('recovery:r2', true), answer('recovery:r2', '', { pending: true })];
  // Only the last part keeps its actions, even while the continuation is still running.
  assert.deepEqual([...continuedAssistantIndices(chain)].sort(), [1, 3]);
  // A new question from the person starts a new reply.
  assert.deepEqual([...continuedAssistantIndices([user('q1', false), answer('q1', 'one'),
    user('q2', false, 'next question'), answer('q2', 'two')])], []);
  // A delegation hand-back that is not a recovery turn keeps both rows as before.
  assert.deepEqual([...continuedAssistantIndices([user('q1', false), answer('q1', 'launched'),
    user('handback', true), answer('handback', 'synthesis')])], []);
});

// 2026-12-16: one question showed two Thinking sections — the failed attempt
// stayed above its running retry, and a delivered answer drew its own Thinking
// above the recovery that carried it on. One question, one reply, one Thinking.
test('one question draws one reply with one Thinking, whatever retries ran under it', async () => {
  const { continuedReplyParts, mergeReplyParts, supersededDelegationAssistantIndices } =
    await import('../src/lib/hermes/super-agent-activity.ts');
  const user = (cid, internal, content = 'list every nerve ending') =>
    ({ role: 'user', content, clientMessageId: cid, internalAgentContinuation: internal });
  const answer = (cid, content, extra = {}) => ({ role: 'assistant', content, clientMessageId: cid, ...extra });

  // A running retry replaces the failed attempt instead of sitting under it.
  const running = [user('q', false), answer('q', "I'll check the endings the list missed.", { failed: true, thinking: 'first try' }),
    user('recovery:r1', true), answer('recovery:r1', '', { pending: true, thinking: 'second try' })];
  assert.deepEqual([...supersededDelegationAssistantIndices(running)], [1]);
  assert.equal(continuedReplyParts(running).size, 0);

  // A delivered answer and its recovery fold into the recovery's row.
  const carried = [user('q', false),
    answer('q', 'Here are the endings.', { thinking: 'planned the list', progressNotes: ['Reading sources'],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, uiResources: [{ id: 'w1' }], createdAt: '2026-12-16T10:00:00Z' }),
    user('recovery:r1', true),
    answer('recovery:r1', 'I also added the blood-chemistry sensors.', { thinking: 'checked the gaps', progressNotes: ['Checking gaps'],
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 }, uiResources: [{ id: 'w1' }, { id: 'w2' }] })];
  const parts = continuedReplyParts(carried);
  assert.deepEqual([...parts.entries()], [[3, [1, 3]]]);
  const merged = mergeReplyParts(parts.get(3).map(index => carried[index]));
  assert.equal(merged.clientMessageId, 'recovery:r1');
  assert.equal(merged.content, 'Here are the endings.\n\nI also added the blood-chemistry sensors.');
  assert.equal(merged.thinking, 'planned the list\n\nchecked the gaps');
  assert.deepEqual(merged.progressNotes, ['Reading sources', 'Checking gaps']);
  assert.equal(merged.usage.totalTokens, 21);
  assert.deepEqual(merged.uiResources.map(resource => resource.id), ['w1', 'w2']);
  assert.equal(merged.createdAt, '2026-12-16T10:00:00Z');

  // While the recovery runs, the reply is still one row, live at its end.
  const live = [...carried.slice(0, 3), answer('recovery:r1', '', { pending: true, reasoning: 'working' })];
  assert.deepEqual([...continuedReplyParts(live).entries()], [[3, [1, 3]]]);
  assert.equal(mergeReplyParts([live[1], live[3]]).content, 'Here are the endings.');

  // A follow-up that is stopped or fails never turns the delivered answer into "Interrupted".
  const stopped = mergeReplyParts([carried[1], answer('recovery:r1', '', { interrupted: true, runtimeError: 'cancelled_by_user' })]);
  assert.equal(stopped.interrupted, false);
  assert.equal(stopped.runtimeError, undefined);
  assert.equal(stopped.content, 'Here are the endings.');

  // Both chat surfaces draw the folded reply as one row.
  for (const surface of ['terminal', 'garden']) {
    const rows = transcriptProjection(surface, carried);
    assert.deepEqual(rows.map(row => row.index), [0, 3], surface);
    assert.equal(rows[1].message.thinking, 'planned the list\n\nchecked the gaps', surface);
  }
  // Two recoveries in a row still make one reply.
  const twice = [...carried, user('recovery:r2', true), answer('recovery:r2', 'Done.')];
  assert.deepEqual([...continuedReplyParts(twice).entries()], [[5, [1, 3, 5]]]);
  // A new question from the person starts a new reply.
  assert.equal(continuedReplyParts([user('q1', false), answer('q1', 'one'), user('q2', false, 'next'), answer('q2', 'two')]).size, 0);
});

test('a reminder posted into the chat is never folded into the reply a recovery carries on', () => {
  const row = (role, id, content, extra = {}) => ({ role, clientMessageId: id, content, ...extra });
  const messages = [
    row('user', 'q1', 'hello?'), row('assistant', 'q1', 'Usage limit reached.', { failed: true }),
    // As the session API delivers it: no metadata flag, only the id.
    row('assistant', 'external-outbound-telegram-1', 'Starting now: bed'),
    row('user', 'recovery:r1', 'hello?', { internalAgentContinuation: true }), row('assistant', 'recovery:r1', 'Hello!'),
  ];
  // The recovery replaces the failed try; the reminder stays a message of its own.
  assert.deepEqual([...supersededDelegationAssistantIndices(messages)], [1]);
  assert.equal(continuedReplyParts(messages).size, 0);
});
