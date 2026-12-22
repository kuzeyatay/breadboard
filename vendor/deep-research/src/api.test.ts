import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import type { Run, RunEvent } from './api';

const temporaryRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), 'breadboard-research-api-'),
);
const stateDirectory = path.join(temporaryRoot, 'state');
const gatewayRequests: http.IncomingMessage[] = [];
const gatewayClosures: Array<Promise<void>> = [];
const NATIVE_RUN_ID = `job_${'a'.repeat(64)}`;
const RECOVERED_NATIVE_RUN_ID = `job_${'b'.repeat(64)}`;

const gateway = http.createServer((request, response) => {
  gatewayRequests.push(request);
  request.resume();
  gatewayClosures.push(
    new Promise(resolve => {
      response.once('close', resolve);
    }),
  );
  // Intentionally keep the model call open. The abort test proves the run's
  // AbortSignal closes it instead of merely hiding late progress in the API.
});
let api: typeof import('./api');

before(async () => {
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const gatewayAddress = gateway.address();
  assert.ok(gatewayAddress && typeof gatewayAddress === 'object');

  process.env.DEEP_RESEARCH_STATE_DIR = stateDirectory;
  process.env.DEEP_RESEARCH_SECRET = 'test-loopback-secret';
  process.env.CHATMOCK_BASE_URL = `http://127.0.0.1:${gatewayAddress.port}/v1`;
  process.env.CHATMOCK_MODEL = 'test-model';
  process.env.DEEP_RESEARCH_STEP_TIMEOUT_MS = '30000';

  api = await import('./api');
});

function fixture(overrides: Partial<Run> = {}): Run {
  return {
    runId: NATIVE_RUN_ID,
    ownerUserId: 7,
    query: 'What changed?',
    userContext: 'private requester profile',
    breadth: 2,
    depth: 1,
    output: 'report',
    status: 'completed',
    createdAt: '2026-08-12T00:00:00.000Z',
    completedAt: '2026-08-12T00:01:00.000Z',
    events: [
      {
        sequenceNumber: 1,
        type: 'run.completed',
        at: '2026-08-12T00:01:00.000Z',
        payload: {},
      },
    ],
    sequence: 1,
    aborted: false,
    learnings: ['Grounded fact [S1]'],
    visitedUrls: ['https://example.com/source'],
    sources: [
      {
        id: 'S1',
        url: 'https://example.com/source',
        query: 'source query',
        retrievedAt: '2026-08-12T00:00:30.000Z',
      },
    ],
    evidence: [
      {
        id: 'E1',
        claim: 'Grounded fact',
        sourceIds: ['S1'],
        query: 'source query',
        depth: 1,
      },
    ],
    warnings: [],
    coverage: {
      totalClaims: 1,
      citedClaims: 1,
      ratio: 1,
      referencedSources: 1,
      totalSources: 1,
      sourceRatio: 1,
    },
    budget: {
      searches: 1,
      modelCalls: 2,
      sources: 1,
      tokens: 15,
      elapsedMs: 1000,
    },
    result: 'Grounded fact [S1]',
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    ...overrides,
  };
}

async function listenApp(): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = api.default.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve())),
      ),
  };
}

function authorized(init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: {
      authorization: 'Bearer test-loopback-secret',
      'content-type': 'application/json',
      ...init.headers,
    },
  };
}

after(async () => {
  gateway.closeAllConnections();
  await new Promise<void>(resolve => gateway.close(() => resolve()));
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
});

test('durable snapshots preserve reports and evidence without persisting requester context', () => {
  const directory = path.join(temporaryRoot, 'store-contract');
  const store = new api.DurableRunStore(directory);
  const original = fixture();

  store.persist(original);

  const raw = JSON.parse(
    fs.readFileSync(path.join(directory, `${original.runId}.json`), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal('userContext' in raw, false);
  assert.equal(raw.result, original.result);
  assert.deepEqual(raw.sources, original.sources);
  assert.deepEqual(raw.evidence, original.evidence);
  assert.deepEqual(raw.coverage, original.coverage);
  assert.equal(
    fs.readdirSync(directory).some(name => name.endsWith('.tmp')),
    false,
  );

  const restored = api.restoreRunSnapshot(store.load()[0]);
  assert.ok(restored);
  assert.equal(restored.userContext, '');
  assert.equal(restored.result, original.result);
  assert.deepEqual(restored.events, original.events);
});

test('event history is bounded while sequence numbers remain monotonic', () => {
  const run = fixture({ events: [], sequence: 0 });
  for (let index = 0; index < 2_100; index += 1) {
    api.appendRunEvent(run, 'research.progress', { index });
  }
  assert.equal(run.events.length, 2_000);
  assert.equal(run.sequence, 2_100);
  assert.equal(run.events[0]?.sequenceNumber, 101);
  assert.equal(run.events.at(-1)?.sequenceNumber, 2_100);
});

test('restart recovery exposes prior events and honestly terminates interrupted work', async () => {
  fs.mkdirSync(stateDirectory, { recursive: true });
  const completed = fixture({
    runId: RECOVERED_NATIVE_RUN_ID,
    createdAt: new Date(Date.now() - 1_000).toISOString(),
    completedAt: new Date().toISOString(),
  });
  const { userContext: _completedContext, ...safeCompleted } = completed;
  fs.writeFileSync(
    path.join(stateDirectory, `${RECOVERED_NATIVE_RUN_ID}.json`),
    JSON.stringify({ schemaVersion: 1, ...safeCompleted }),
  );
  const interrupted = fixture({
    runId: 'interrupted-run',
    status: 'running',
    completedAt: undefined,
    result: undefined,
    events: [
      {
        sequenceNumber: 1,
        type: 'run.started',
        at: '2026-08-12T00:00:00.000Z',
        payload: {},
      },
    ],
    sequence: 1,
  });
  const { userContext: _context, ...safeInterrupted } = interrupted;
  fs.writeFileSync(
    path.join(stateDirectory, 'interrupted-run.json'),
    JSON.stringify({ schemaVersion: 1, ...safeInterrupted }),
  );

  const service = await listenApp();
  try {
    const runResponse = await fetch(
      `${service.baseUrl}/runs/interrupted-run?userId=7`,
      authorized(),
    );
    assert.equal(runResponse.status, 200);
    const body = (await runResponse.json()) as {
      data: {
        status: string;
        failure?: { code: string };
        lastSequence: number;
      };
    };
    assert.equal(body.data.status, 'failed');
    assert.equal(body.data.failure?.code, 'service_restarted');
    assert.equal(body.data.lastSequence, 2);

    const completedResponse = await fetch(
      `${service.baseUrl}/runs/${RECOVERED_NATIVE_RUN_ID}?userId=7`,
      authorized(),
    );
    assert.equal(completedResponse.status, 200);
    const completedBody = (await completedResponse.json()) as {
      data: {
        status: string;
        result: string;
        sourceCount: number;
        evidenceCount: number;
      };
    };
    assert.equal(completedBody.data.status, 'completed');
    assert.equal(completedBody.data.result, completed.result);
    assert.equal(completedBody.data.sourceCount, 1);
    assert.equal(completedBody.data.evidenceCount, 1);

    const eventsResponse = await fetch(
      `${service.baseUrl}/runs/interrupted-run/events?userId=7&since=0`,
      authorized(),
    );
    const eventsBody = (await eventsResponse.json()) as { data: RunEvent[] };
    assert.deepEqual(
      eventsBody.data.map(event => event.type),
      ['run.started', 'run.failed'],
    );
    assert.equal(eventsBody.data[1]?.payload.error, 'service_restarted');

    const persisted = JSON.parse(
      fs.readFileSync(
        path.join(stateDirectory, 'interrupted-run.json'),
        'utf8',
      ),
    ) as { status: string; failure: { code: string } };
    assert.equal(persisted.status, 'failed');
    assert.equal(persisted.failure.code, 'service_restarted');
  } finally {
    await service.close();
  }
});

test('native run identity survives HTTP creation, ownership checks, event replay and cancellation', async () => {
  const service = await listenApp();
  try {
    const createResponse = await fetch(
      `${service.baseUrl}/runs`,
      authorized({
        method: 'POST',
        body: JSON.stringify({
          runId: NATIVE_RUN_ID,
          ownerUserId: 7,
          query: 'Research cancellation behavior',
          breadth: 1,
          depth: 1,
          output: 'report',
        }),
      }),
    );
    assert.equal(createResponse.status, 200);
    const created = (await createResponse.json()) as { data: { runId: string } };
    assert.equal(created.data.runId, NATIVE_RUN_ID, 'the supplied ID must not become a UUID');
    const otherOwner = await fetch(`${service.baseUrl}/runs/${NATIVE_RUN_ID}?userId=8`, authorized());
    assert.equal(otherOwner.status, 404);
    const summary = await fetch(`${service.baseUrl}/runs/${NATIVE_RUN_ID}?userId=7`, authorized());
    assert.equal((await summary.json()).data.runId, NATIVE_RUN_ID);

    const requestDeadline = Date.now() + 5_000;
    while (gatewayRequests.length === 0 && Date.now() < requestDeadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(
      gatewayRequests.length,
      1,
      'the planning model request should be in flight',
    );

    const abortResponse = await fetch(
      `${service.baseUrl}/runs/${NATIVE_RUN_ID}/abort`,
      authorized({ method: 'POST', body: JSON.stringify({ userId: 7 }) }),
    );
    assert.equal(abortResponse.status, 200);
    const aborted = (await abortResponse.json()) as {
      data: { status: string; lastSequence: number };
    };
    assert.equal(aborted.data.status, 'aborted');

    await Promise.race([
      gatewayClosures[0],
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('model request was not cancelled')),
          5_000,
        ),
      ),
    ]);

    const eventsResponse = await fetch(
      `${service.baseUrl}/runs/${NATIVE_RUN_ID}/events?userId=7&since=0`,
      authorized(),
    );
    const eventsBody = (await eventsResponse.json()) as { data: RunEvent[] };
    assert.equal(
      eventsBody.data.filter(event => event.type === 'run.aborted').length,
      1,
    );
    assert.equal(
      eventsBody.data.some(event => event.type === 'run.failed'),
      false,
    );
  } finally {
    await service.close();
  }
});

test('snapshot identifiers preserve the native bound and reject unsafe values', () => {
  const store = new api.DurableRunStore(path.join(temporaryRoot, 'identifier-contract'));
  for (const runId of [NATIVE_RUN_ID, 'a'.repeat(128), 'legacy-short-id']) {
    const run = fixture({ runId });
    store.persist(run);
    assert.equal(api.restoreRunSnapshot({ schemaVersion: 1, ...run })?.runId, runId);
  }
  assert.equal(store.load().length, 3);
  for (const runId of ['a'.repeat(129), '../outside', 'path/name', 'path\\name', 'bad\u0000id', '']) {
    assert.throws(() => store.persist(fixture({ runId })), /invalid_run_id/);
    assert.equal(api.restoreRunSnapshot({ schemaVersion: 1, ...fixture({ runId }) }), null);
  }
});

test('invalid supplied IDs are rejected before uncorrelated research begins', async () => {
  const service = await listenApp();
  const requestsBefore = gatewayRequests.length;
  try {
    for (const runId of ['a'.repeat(129), '../outside', '', null, 1]) {
      const response = await fetch(`${service.baseUrl}/runs`, authorized({
        method: 'POST',
        body: JSON.stringify({ runId, ownerUserId: 7, query: 'Invalid identity must not launch research', breadth: 1, depth: 1, output: 'answer' }),
      }));
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, 'invalid_run_id');
    }
    assert.equal(gatewayRequests.length, requestsBefore);
  } finally { await service.close(); }
});

test('recovery skips mismatched snapshot names and malformed scalar values', () => {
  const directory = path.join(temporaryRoot, 'damaged');
  const store = new api.DurableRunStore(directory);
  store.persist(fixture({ runId: 'original' }));
  fs.copyFileSync(path.join(directory, 'original.json'), path.join(directory, 'mismatched.json'));
  const oversized = path.join(directory, 'oversized.json');
  fs.writeFileSync(oversized, '');
  fs.truncateSync(oversized, 32 * 1024 * 1024 + 1);
  fs.writeFileSync(path.join(directory, 'broken.json'), '{');
  assert.equal(store.load().length, 1);
  assert.equal(fs.statSync(oversized).size, 32 * 1024 * 1024 + 1);
  assert.equal(api.restoreRunSnapshot({ schemaVersion: 1, ...fixture(), status: {} }), null);
  assert.equal(api.restoreRunSnapshot({ schemaVersion: 1, ...fixture(), ownerUserId: { toString: null } }), null);
  assert.equal(api.restoreRunSnapshot({ schemaVersion: 1, ...fixture(), ownerUserId: [7] }), null);
});

test('the managed server stops active research, saves its last event and releases HTTP', async t => {
  const serviceDirectory = path.join(temporaryRoot, 'managed');
  fs.writeFileSync(serviceDirectory, 'transient obstruction');
  const reserve = http.createServer();
  await new Promise<void>(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const address = reserve.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  const origin = 'http://127.0.0.1:' + address.port;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/api.ts'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
      TEMP: temporaryRoot, TMP: temporaryRoot, HOME: temporaryRoot, USERPROFILE: temporaryRoot,
      BREADBOARD_RUNTIME_V2_ACTIVE: '1',
      DEEP_RESEARCH_HOST: '127.0.0.1', DEEP_RESEARCH_PORT: String(address.port),
      DEEP_RESEARCH_SECRET: 'test-loopback-secret', DEEP_RESEARCH_STATE_DIR: serviceDirectory,
      CHATMOCK_BASE_URL: process.env.CHATMOCK_BASE_URL, CHATMOCK_MODEL: 'test-model',
    },
    stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true,
  });
  const exit = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-600); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  });
  const deadline = Date.now() + 15_000;
  let ready = false;
  while (!ready && child.exitCode === null && Date.now() < deadline) {
    try {
      const probe = await fetch(origin + '/health', { signal: AbortSignal.timeout(1000) });
      ready = (await probe.json()).ready;
    } catch { /* Wait for the loopback socket. */ }
    if (!ready) await delay(50);
  }
  assert.ok(ready, stderr);
  assert.equal((await (await fetch(origin + '/health')).json()).persistence.healthy, false);
  fs.unlinkSync(serviceDirectory);
  const store = new api.DurableRunStore(serviceDirectory);
  store.persist(fixture({ runId: 'prior', completedAt: new Date().toISOString() }));
  const prior = await fetch(origin + '/runs/prior?userId=7', authorized());
  assert.equal(prior.status, 200);
  await prior.arrayBuffer();
  assert.equal((await (await fetch(origin + '/health')).json()).persistence.healthy, true);
  const start = gatewayRequests.length;
  for (const ownerUserId of [[7], { toString: null }, Number.MAX_SAFE_INTEGER + 10]) {
    const invalid = await fetch(origin + '/runs', authorized({
      method: 'POST', body: JSON.stringify({ ownerUserId, query: 'invalid' }),
    }));
    assert.equal(invalid.status, 400);
    await invalid.arrayBuffer();
  }
  assert.equal(gatewayRequests.length, start);
  const response = await fetch(origin + '/runs', authorized({
    method: 'POST',
    body: JSON.stringify({ runId: 'active', ownerUserId: 7, query: 'Local test', output: 'answer' }),
  }));
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  const requestDeadline = Date.now() + 5_000;
  while (gatewayRequests.length === start && Date.now() < requestDeadline) await delay(10);
  assert.equal(gatewayRequests.length, start + 1);
  const partial = http.request(origin + '/runs', { method: 'POST', headers: { authorization: 'Bearer test-loopback-secret', 'content-type': 'application/json' } });
  partial.on('error', () => {});
  t.after(() => { partial.destroy(); });
  partial.write('{"pending":');
  child.stdin.write('{"type":"stop",');
  const probe = await fetch(origin + '/health');
  assert.equal((await probe.json()).activeRuns, 1);
  child.stdin.write('"force":false}\n');
  const result = await Promise.race([exit, delay(4_000, null, { ref: false })]);
  assert.deepEqual(result, [0, null], stderr || 'the service did not drain before its stop deadline');
  const closed = gatewayClosures[start];
  assert.ok(closed);
  assert.equal(await Promise.race([closed.then(() => true), delay(1000, false, { ref: false })]), true);
  const saved = JSON.parse(fs.readFileSync(path.join(serviceDirectory, 'active.json'), 'utf8'));
  assert.equal(saved.status, 'aborted');
  assert.equal(saved.events.at(-1).type, 'run.aborted');
  assert.equal(saved.events.filter((event: RunEvent) => event.type === 'run.aborted').length, 1);
});
