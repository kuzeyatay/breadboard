import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import {
  DEFAULT_VLM_OCR_BASE_URL,
  DEFAULT_VLM_OCR_HF_REPO,
  loadVlmOcrConfig,
  normalizeVlmBaseUrl,
  vlmOcrServerHost,
  vlmOcrServerIsLocal,
  vlmOcrServerPort,
} from '../src/lib/vlm-ocr/config.ts';
import { buildVlmOcrServerArgs, ensureVlmOcrServer, probeVlmOcrServer, vlmOcrWeightsSource } from '../src/lib/vlm-ocr/server.ts';
import { runVlmOcrPage, streamDeltaText } from '../src/lib/vlm-ocr/client.ts';
import { VlmOcrRequestError } from '../src/lib/vlm-ocr/errors.ts';
import {
  parsePageBatchesWithVlm,
  parsePagesWithVlm,
} from '../src/lib/vlm-ocr/parse.ts';
import { VLM_OCR_TASK_PROMPTS } from '../src/lib/vlm-ocr/prompts.ts';

const noopEnsure = async () => {};

function fakePage(pageNumber) {
  return {
    label: `Page ${pageNumber}`,
    pageNumber,
    dataUrl: `data:image/jpeg;base64,page${pageNumber}`,
  };
}

// ── Config ──────────────────────────────────────────────────────────────────

test('the base URL is normalized to an OpenAI-compatible /v1 root', () => {
  assert.equal(normalizeVlmBaseUrl('127.0.0.1:9000', 'fallback'), 'http://127.0.0.1:9000/v1');
  assert.equal(
    normalizeVlmBaseUrl('http://127.0.0.1:9000/v1/', 'fallback'),
    'http://127.0.0.1:9000/v1',
  );
  assert.equal(normalizeVlmBaseUrl('', 'fallback'), 'fallback');
  assert.equal(normalizeVlmBaseUrl('::not a url::', 'fallback'), 'fallback');
});

test('defaults avoid the ports Scriberr and Quartz already use', () => {
  const config = loadVlmOcrConfig({});
  assert.equal(config.baseUrl, DEFAULT_VLM_OCR_BASE_URL);
  assert.equal(vlmOcrServerPort(config), 8077);
  assert.notEqual(vlmOcrServerPort(config), 8080, 'llama.cpp default collides with Scriberr');
  assert.notEqual(vlmOcrServerPort(config), 8081, 'Quartz');
  assert.equal(config.hfRepo, DEFAULT_VLM_OCR_HF_REPO);
  assert.equal(config.enabled, true);
  assert.equal(config.autoStart, true);
  // Upstream's decoding settings for this model.
  assert.equal(config.temperature, 0);
  assert.equal(config.topK, 1);
  assert.equal(config.topP, 1);
  assert.equal(config.repeatPenalty, 1);
  assert.equal(config.maxTokens, 4096);
  assert.equal(config.contextSize, 10240);
});

test('env overrides are parsed and out-of-range values fall back', () => {
  const config = loadVlmOcrConfig({
    VLM_OCR_ENABLED: 'false',
    VLM_OCR_BASE_URL: 'localhost:9999',
    VLM_OCR_AUTO_START: 'no',
    VLM_OCR_MAX_PAGES: '12',
    VLM_OCR_PAGE_IMAGE_WIDTH: '99999',
    VLM_OCR_CONCURRENCY: '3',
  });
  assert.equal(config.enabled, false);
  assert.equal(config.autoStart, false);
  assert.equal(config.baseUrl, 'http://localhost:9999/v1');
  assert.equal(config.maxPages, 12);
  assert.equal(config.pageImageWidth, 1400, 'out-of-range width falls back');
  assert.equal(config.concurrency, 3);
});

test('timeouts outside the Node timer range fall back to the configured defaults', () => {
  const config = loadVlmOcrConfig({ VLM_OCR_REQUEST_TIMEOUT_MS: '2147483648', VLM_OCR_STARTUP_TIMEOUT_MS: '999999999999' });
  const defaults = loadVlmOcrConfig({});
  assert.equal(config.requestTimeoutMs, defaults.requestTimeoutMs);
  assert.equal(config.startupTimeoutMs, defaults.startupTimeoutMs);
});

test('a remote base URL is recognized as not startable from here', () => {
  const local = loadVlmOcrConfig({});
  assert.equal(vlmOcrServerIsLocal(local), true);
  const remote = loadVlmOcrConfig({ VLM_OCR_BASE_URL: 'http://gpu-box.lan:8077' });
  assert.equal(vlmOcrServerHost(remote), 'gpu-box.lan');
  assert.equal(vlmOcrServerIsLocal(remote), false);
});

// ── Server arguments ────────────────────────────────────────────────────────

test('llama-server is launched with the model and its vision projector', () => {
  const args = buildVlmOcrServerArgs(loadVlmOcrConfig({}));
  assert.ok(!args.includes('--sleep-idle-seconds'));
  assert.deepEqual(args, [
    '--host', '127.0.0.1',
    '--port', '8077',
    '--alias', 'hunyuan-ocr',
    '--ctx-size', '10240',
    '--n-predict', '4096',
    '--parallel', '1',
    '--cache-ram', '0',
    '--no-cache-prompt',
    '--jinja',
    '-hf', 'ggml-org/HunyuanOCR-GGUF:Q8_0',
  ]);
});

test('explicit GGUF paths replace the Hugging Face download', () => {
  const config = loadVlmOcrConfig({
    VLM_OCR_MODEL_PATH: '/models/hyocr.gguf',
    VLM_OCR_MMPROJ_PATH: '/models/mmproj-hyocr.gguf',
    VLM_OCR_GPU_LAYERS: '99',
    VLM_OCR_CONCURRENCY: '3',
  });
  const args = buildVlmOcrServerArgs(config);
  assert.ok(!args.includes('-hf'));
  assert.equal(args[args.indexOf('--model') + 1], '/models/hyocr.gguf');
  assert.equal(args[args.indexOf('--mmproj') + 1], '/models/mmproj-hyocr.gguf');
  assert.equal(args[args.indexOf('--sleep-idle-seconds') + 1], '300');
  assert.equal(args[args.indexOf('--n-gpu-layers') + 1], '99');
  assert.equal(args[args.indexOf('--parallel') + 1], '3');
  assert.match(vlmOcrWeightsSource(config), /hyocr\.gguf \+ .*mmproj/);
});

// ── Streaming ───────────────────────────────────────────────────────────────

test('stream deltas are read and terminators ignored', () => {
  assert.equal(
    streamDeltaText(JSON.stringify({ choices: [{ delta: { content: 'ab' } }] })),
    'ab',
  );
  assert.equal(streamDeltaText('[DONE]'), '');
  assert.equal(streamDeltaText('not json'), '');
  assert.equal(streamDeltaText(JSON.stringify({ choices: [] })), '');
});

test('a half-open SSE body cannot outlive the VLM page deadline', async () => {
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`,
            ),
          );
          // Deliberately never close: this models llama-server ending its slot
          // without completing the HTTP response body.
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );

  try {
    const startedAt = Date.now();
    await assert.rejects(
      runVlmOcrPage({
        config: {
          ...loadVlmOcrConfig({}),
          model: 'hunyuan-ocr',
          requestTimeoutMs: 25,
        },
        dataUrl: 'data:image/jpeg;base64,page',
        prompt: VLM_OCR_TASK_PROMPTS.doc_parse,
      }),
      (error) =>
        error instanceof VlmOcrRequestError &&
        /did not answer within 0s/.test(error.message),
    );
    assert.ok(Date.now() - startedAt < 1_000, 'the stalled body should be bounded');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('model discovery shares the page deadline and the health probe deadline covers the body', async (t) => {
  const config = { ...loadVlmOcrConfig({}), baseUrl: 'http://ocr.invalid/v1', model: '', requestTimeoutMs: 25 };
  let cancelled = 0;
  const fallbackTimers = [];
  t.after(() => fallbackTimers.forEach(clearTimeout));
  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(url.endsWith('/models'));
    let timer;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":['));
        timer = setTimeout(() => controller.close(), 250);
        fallbackTimers.push(timer);
      },
      cancel() { cancelled++; clearTimeout(timer); },
    }));
  });
  const probe = await probeVlmOcrServer(config, 25);
  assert.equal(probe.ok, false);
  assert.equal(probe.detail, 'no response');
  await assert.rejects(runVlmOcrPage({ config, dataUrl: 'data:,fixture', prompt: 'read' }), /did not answer within/);
  assert.equal(cancelled, 2);
});

test('a completed OCR page returns even when the server keeps its connection open', async (t) => {
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"page"}}]}\n\ndata: [DO'));
      controller.enqueue(new TextEncoder().encode('NE]\r\n\r\n'));
    },
    cancel() { cancelled = true; },
  })));
  const config = { ...loadVlmOcrConfig({}), model: 'ocr', requestTimeoutMs: 50 };
  const result = await runVlmOcrPage({ config, dataUrl: 'data:,fixture', prompt: 'read' });
  assert.deepEqual(result, { text: 'page', earlyStopped: false });
  assert.equal(cancelled, true);
});

test('unreadable or interrupted page streams retry the same page without saving partial text', async t => {
  const events = [
    'data: {"choices":[{"delta":{"content":"partial page"}}]}\n\n',
    'data: {"error":{"message":"internal worker data"}}\n\ndata: [DONE]\n\n',
    'data: {"choices":[invalid\n\ndata: [DONE]\n\n',
    'data: {"choices":[{"delta":{"content":"whole page"},"finish_reason":"stop"}]}\n\n',
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(events.shift(),
    { headers: { 'content-type': 'text/event-stream; charset=utf-8' } }));
  const result = await parsePagesWithVlm({
    config: { ...loadVlmOcrConfig({}), model: 'ocr' },
    pages: [fakePage(1)], ensureServer: noopEnsure,
  });
  assert.equal(fetch.mock.callCount(), 4);
  assert.equal(result.failedPages, 0);
  assert.match(result.markdown, /whole page/);
  assert.doesNotMatch(result.markdown, /partial page|internal worker data/);
});

test('a stream that reaches the token limit preserves the text and reports truncation', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(
    'data: {"choices":[{"delta":{"content":"first words"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } }));
  const result = await parsePagesWithVlm({
    config: { ...loadVlmOcrConfig({}), model: 'ocr' },
    pages: [fakePage(1)], ensureServer: noopEnsure,
  });
  assert.equal(result.truncatedPages, 1);
  assert.match(result.markdown, /first words/);
  assert.match(result.warnings.join(' '), /token limit/);
});

test('cancelled uploads stop OCR discovery, even while the models response is hanging', async t => {
  const timer = setTimeout(() => {}, 4000);
  t.after(() => clearTimeout(timer));
  const controller = new AbortController();
  const config = { ...loadVlmOcrConfig({}), startupTimeoutMs: 200 };
  let closed = false;
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start() { setTimeout(() => controller.abort(), 20); },
    cancel() { closed = true; },
  })));
  const args = { config, pages: [fakePage(1)], signal: controller.signal };
  const time = performance.now();
  await assert.rejects(parsePagesWithVlm(args), { name: 'AbortError' });
  assert.ok(performance.now() - time < 1000);
  assert.equal(closed, true);
  await assert.rejects(parsePagesWithVlm(args), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('a managed server that never becomes ready cannot extend the overall startup deadline', async t => {
  const timer = setTimeout(() => {}, 4000);
  t.after(() => clearTimeout(timer));
  const config = { ...loadVlmOcrConfig({}), startupTimeoutMs: 90 };
  let closed = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    cancel() { closed = true; },
  })));
  const time = performance.now();
  await assert.rejects(ensureVlmOcrServer(config, undefined, { VLM_OCR_RUNTIME_MANAGED: '1' }),
    { name: 'VlmOcrUnavailableError' });
  assert.equal(closed, true);
  assert.ok(performance.now() - time < 800);
});

test('a previously cancelled page sends no request even with an explicit model', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(''));
  const config = { ...loadVlmOcrConfig({}), model: 'ocr' };
  await assert.rejects(runVlmOcrPage({ config, dataUrl: 'data:,fixture', prompt: 'read', signal: AbortSignal.abort() }),
    { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('OCR recovers after oversized model listings and partial events on a real HTTP connection', async (t) => {
  let phase = 'listing';
  const server = createServer((request, response) => {
    if (request.url === '/v1/models') {
      if (phase === 'listing') {
        response.write('{"data":[');
        response.end(' '.repeat(1024 * 1024));
      } else {
        response.end(JSON.stringify({ data: [{ id: 'ocr' }] }));
      }
      return;
    }
    if (phase === 'event') {
      response.write('data: ');
      response.end('x'.repeat(1024 * 1024));
    } else if (phase === 'error') {
      response.writeHead(503);
      response.write('starting '.repeat(250));
      // The service keeps writing its error. The client can finish once it has enough detail.
    } else {
      response.end('data: {"choices":[{"delta":{"content":"Résumé"}}]}');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const config = { ...loadVlmOcrConfig({}), baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: '', requestTimeoutMs: 2000 };
  const page = () => runVlmOcrPage({ config, dataUrl: 'data:,fixture', prompt: 'read' });
  assert.match((await probeVlmOcrServer(config)).detail, /listing is too large/);
  phase = 'event';
  await assert.rejects(page(), /oversized event/);
  phase = 'error';
  await assert.rejects(page(), error => error.status === 503 && /starting/.test(error.message) && error.message.length < 500);
  phase = 'ready';
  assert.deepEqual(await page(), { text: 'Résumé', earlyStopped: false });
});

// ── Page pipeline ───────────────────────────────────────────────────────────

test('each page is sent the official prompt and lands under its own heading', async () => {
  const seen = [];
  const result = await parsePagesWithVlm({
    config: loadVlmOcrConfig({}),
    pages: [fakePage(1), fakePage(2)],
    ensureServer: noopEnsure,
    runner: async ({ dataUrl, prompt }) => {
      seen.push({ dataUrl, prompt });
      return { text: `# Heading ${dataUrl.slice(-1)}\n\nBody text.`, earlyStopped: false };
    },
  });

  assert.equal(seen.length, 2);
  assert.equal(seen[0].prompt, VLM_OCR_TASK_PROMPTS.doc_parse);
  assert.ok(result.markdown.includes('## Page 1'));
  assert.ok(result.markdown.includes('## Page 2'));
  // The document's own headings are pushed below the page headings.
  assert.ok(result.markdown.includes('### Heading 1'));
  assert.equal(result.failedPages, 0);
  assert.deepEqual(result.warnings, []);
});

test('large documents consume one rendered VLM page batch at a time', async () => {
  const progress = [];
  const consumedBatches = [];
  let activeBatch = null;

  async function* batches() {
    for (const numbers of [[1, 2, 3, 4], [5, 6, 7, 8], [9]]) {
      assert.equal(activeBatch, null, 'the prior image batch must be released first');
      activeBatch = numbers;
      yield numbers.map(fakePage);
      consumedBatches.push(numbers);
      activeBatch = null;
    }
  }

  const result = await parsePageBatchesWithVlm({
    config: loadVlmOcrConfig({}),
    batches: batches(),
    totalPages: 9,
    ensureServer: noopEnsure,
    onProgress: (step) => progress.push(step),
    runner: async ({ dataUrl }) => {
      const pageNumber = Number(dataUrl.slice(-1));
      assert.ok(activeBatch.includes(pageNumber));
      return { text: `Content ${pageNumber}.`, earlyStopped: false };
    },
  });

  assert.deepEqual(consumedBatches, [[1, 2, 3, 4], [5, 6, 7, 8], [9]]);
  assert.equal(result.pages.length, 9);
  assert.match(result.markdown, /## Page 9/);
  assert.equal(progress.at(-1), 'Parsing with the VLM (9/9 pages).');
});

test('a task other than doc_parse sends that task\'s official prompt', async () => {
  let sent = '';
  await parsePagesWithVlm({
    config: loadVlmOcrConfig({}),
    pages: [fakePage(1)],
    task: 'table',
    ensureServer: noopEnsure,
    runner: async ({ prompt }) => {
      sent = prompt;
      return { text: 'x', earlyStopped: false };
    },
  });
  assert.equal(sent, VLM_OCR_TASK_PROMPTS.table);
});

test('one failing page does not lose the rest of the document', async () => {
  const result = await parsePagesWithVlm({
    config: loadVlmOcrConfig({}),
    pages: [fakePage(1), fakePage(2), fakePage(3)],
    ensureServer: noopEnsure,
    runner: async ({ dataUrl }) => {
      if (dataUrl.endsWith('2')) throw new Error('server said no');
      return { text: 'Readable content.', earlyStopped: false };
    },
  });

  assert.equal(result.failedPages, 1);
  assert.equal(result.pages.length, 3);
  assert.ok(result.markdown.includes('## Page 1'));
  assert.ok(result.markdown.includes('## Page 3'));
  assert.match(result.warnings.join(' '), /Page 2.*server said no/);
});

test('a transient model transport loss waits for recovery and retries the interrupted page', async () => {
  let runs = 0;
  let ensured = 0;
  const progress = [];
  const result = await parsePagesWithVlm({
    config: loadVlmOcrConfig({}),
    pages: [fakePage(1)],
    ensureServer: async () => {
      ensured += 1;
    },
    onProgress: (step) => progress.push(step),
    runner: async () => {
      runs += 1;
      if (runs === 1) throw new VlmOcrRequestError('connection closed');
      return { text: 'Recovered content.', earlyStopped: false };
    },
  });

  assert.equal(runs, 2);
  assert.equal(ensured, 2, 'initial readiness plus recovery readiness');
  assert.equal(result.failedPages, 0);
  assert.match(result.markdown, /Recovered content/);
  assert.ok(progress.some((step) => step.includes('Recovering the local OCR model server')));
});

test('a page cut short by repetition is reported, not silently truncated', async () => {
  const result = await parsePagesWithVlm({
    config: loadVlmOcrConfig({}),
    pages: [fakePage(1)],
    ensureServer: noopEnsure,
    runner: async () => ({ text: 'Partial content.', earlyStopped: true }),
  });
  assert.equal(result.truncatedPages, 1);
  assert.match(result.warnings.join(' '), /repeating itself/);
});

test('VLM_OCR_MAX_PAGES caps the run and says so', async () => {
  let calls = 0;
  const result = await parsePagesWithVlm({
    config: loadVlmOcrConfig({ VLM_OCR_MAX_PAGES: '2' }),
    pages: [fakePage(1), fakePage(2), fakePage(3)],
    ensureServer: noopEnsure,
    runner: async () => {
      calls += 1;
      return { text: 'ok', earlyStopped: false };
    },
  });
  assert.equal(calls, 2);
  assert.match(result.warnings.join(' '), /Only the first 2 of 3 pages/);
});

test('model output is lowered to renderable markdown before it is returned', async () => {
  const result = await parsePagesWithVlm({
    config: loadVlmOcrConfig({}),
    pages: [fakePage(1)],
    ensureServer: noopEnsure,
    runner: async () => ({
      text:
        '<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>\n\n' +
        'Threshold <t> exceeded.\n\n$$ \\left( x + 1',
      earlyStopped: false,
    }),
  });

  assert.ok(!result.markdown.includes('<table'));
  assert.ok(result.markdown.includes('| a | b |'));
  assert.ok(!result.markdown.includes('<t>'));
  assert.ok(result.markdown.includes('\\right.'), 'the open \\left was balanced');
});

test('the model server is only contacted once per document', async () => {
  let ensured = 0;
  await parsePagesWithVlm({
    config: loadVlmOcrConfig({}),
    pages: [fakePage(1), fakePage(2)],
    ensureServer: async () => {
      ensured += 1;
    },
    runner: async () => ({ text: 'ok', earlyStopped: false }),
  });
  assert.equal(ensured, 1);
});

test('an aborted upload propagates instead of saving a half-read document', async () => {
  const controller = new AbortController();
  await assert.rejects(
    parsePagesWithVlm({
      config: loadVlmOcrConfig({}),
      pages: [fakePage(1), fakePage(2)],
      signal: controller.signal,
      ensureServer: noopEnsure,
      runner: async () => {
        controller.abort();
        return { text: 'partial', earlyStopped: false };
      },
    }),
    (error) => error.name === 'AbortError',
  );
});
