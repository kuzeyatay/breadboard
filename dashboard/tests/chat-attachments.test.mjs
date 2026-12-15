import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  attachmentOnlyMessageText,
  attachmentsForRequest,
  chatMessageAttachments,
  extractChatAttachments,
  imageFilesFromClipboard,
  normalizeChatMessageAttachments,
  productAttachmentPromptText,
  reusableChatAttachments,
  unavailableWorkspaceView,
  unreusableChatAttachmentNames,
  visibleChatMessageText,
  visibleChatMessageAttachments,
} from '../src/lib/chat-attachments.ts';
import { collectUploads } from '../src/lib/conversations/uploads.ts';
import { parseChatAttachments } from '../src/lib/chat-attachments-request.ts';

test('automatic PDF evidence stays available across storage and retry without rendering attachments', () => {
  const context = [
    { type: 'text', name: 'PDF reading context.txt', text: 'Page 6', context: 'pdf' },
    { type: 'document', name: 'studyguide.pdf', blobId: `doc_${'a'.repeat(32)}`, format: 'pdf', text: 'Lecture 3', context: 'pdf' },
    { type: 'image', name: 'Current PDF view.png', dataUrl: 'data:image/png;base64,aGVsbG8=', context: 'pdf' },
  ];
  const picked = { type: 'image', name: 'my-screenshot.png', dataUrl: 'data:image/png;base64,aGVsbG8=' };
  const parsed = parseChatAttachments([...context, picked]);
  assert.deepEqual(parsed.slice(0, 3), context);
  const retained = normalizeChatMessageAttachments(JSON.parse(JSON.stringify(chatMessageAttachments(parsed))));
  assert.deepEqual(retained.slice(0, 3).map(a => a.context), ['pdf', 'pdf', 'pdf']);
  const visible = visibleChatMessageAttachments(retained, parsed.map(a => a.name));
  assert.deepEqual(visible.attachments, [picked]);
  assert.deepEqual(visible.attachmentNames, [picked.name]);
  const reused = reusableChatAttachments(retained);
  assert.equal(reused.find(a => a.type === 'document').context, 'pdf');
  assert.equal(reused.find(a => a.name === 'Current PDF view.png').context, 'pdf');
  assert.equal(reused.find(a => a.name === picked.name).context, undefined);
});

test('reader context does not displace uploaded files past position twelve on restore', () => {
  const page = { title: 'Guide', pageNumber: 8 };
  const context = { type: 'text', context: 'pdf', pdfPage: page, name: 'PDF reading context.txt', text: 'Page 8' };
  const images = Array.from({ length: 12 }, (_, i) => ({
    type: 'image', name: `screen-${i}.png`, dataUrl: 'data:image/png;base64,AAAA',
  }));
  const document = { type: 'document', name: 'updated.pdf', format: 'pdf', blobId: `doc_${'c'.repeat(32)}`, text: '' };
  const parsed = parseChatAttachments([context, ...images, document]);
  const saved = chatMessageAttachments(parsed);
  const restored = normalizeChatMessageAttachments(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(restored, saved);
  assert.deepEqual(restored[0].pdfPage, page);
  const visible = visibleChatMessageAttachments(restored, parsed.map(file => file.name));
  assert.equal(visible.attachments.length, 13);
  assert.equal(visible.attachments.at(-1).blobId, document.blobId);
  assert.deepEqual(visible.attachmentNames, [...images, document].map(file => file.name));
});

test('a saved PDF turn whose screenshot bytes were dropped never shows the screenshot name as a file', () => {
  // The transcript loader strips the PDF view image; only its name survives.
  const retained = [
    { type: 'file', name: 'PDF reading context.txt', context: 'pdf', pdfPage: { title: 'Welch Labs', pageNumber: 34 } },
    { type: 'document', name: 'welch.pdf', blobId: `doc_${'c'.repeat(32)}`, format: 'pdf', context: 'pdf' },
  ];
  const names = ['PDF reading context.txt', 'welch.pdf', 'Current PDF view — pages 34.png', 'Current PDF view — pages 33, 34.png', 'notes.png'];
  assert.deepEqual(visibleChatMessageAttachments(retained, names).attachmentNames, ['notes.png']);
});

test('page references keep a reopenable address and reject anything else', () => {
  const parse = (url) => parseChatAttachments([
    { type: 'text', name: 'Current page', text: 'x', context: 'web', webPage: { title: 'Docs', url } },
  ])[0].webPage;
  assert.deepEqual(parse('https://example.com/a?b=1'), { title: 'Docs', url: 'https://example.com/a?b=1' });
  assert.deepEqual(parse('/garden/physics/preview?note=lms'), { title: 'Docs', url: '/garden/physics/preview?note=lms' });
  for (const bad of ['javascript:alert(1)', '//evil.example', 'file:///C:/x', 42]) {
    assert.deepEqual(parse(bad), { title: 'Docs' });
  }
});

test('older PDF context bundles are hidden while user attachments retain their previews', () => {
  const attachments = [
    { type: 'file', name: 'PDF reading context.txt' },
    { type: 'document', name: 'studyguide-annotated.pdf', format: 'pdf', blobId: `doc_${'b'.repeat(32)}` },
    { type: 'image', name: 'Current PDF view.png', dataUrl: 'data:image/png;base64,aGVsbG8=' },
    { type: 'file', name: 'notes.txt' },
    { type: 'image', name: 'my-screenshot.png', dataUrl: 'data:image/png;base64,aGVsbG8=' },
  ];
  assert.deepEqual(visibleChatMessageAttachments(attachments, attachments.map(a => a.name)), {
    attachments: attachments.slice(3), attachmentNames: ['notes.txt', 'my-screenshot.png'],
  });
  assert.deepEqual(visibleChatMessageAttachments([attachments[1]], [attachments[1].name]), {
    attachments: [attachments[1]], attachmentNames: [attachments[1].name],
  });
});

test('workspace views stay with retries and never appear in Uploads, even beside a file with the same name', () => {
  const upload = { type: 'image', name: 'Current Breadboard view.jpg', dataUrl: 'data:image/jpeg;base64,aGVsbG8=' };
  const view = { ...upload, context: 'workspace' };
  const parsed = parseChatAttachments([view, upload]);
  const saved = normalizeChatMessageAttachments(JSON.parse(JSON.stringify(chatMessageAttachments(parsed))));
  assert.deepEqual(reusableChatAttachments(saved), [view, upload]);
  assert.deepEqual(visibleChatMessageAttachments(saved, [view.name, upload.name]),
    { attachments: [upload], attachmentNames: [upload.name] });
  const uploads = collectUploads([{ message_id: 10, metadata: JSON.stringify({attachments:saved}) }]);
  assert.deepEqual(uploads.map(item => item.id), ['10-1']);
  const unavailable = unavailableWorkspaceView();
  assert.deepEqual(reusableChatAttachments(chatMessageAttachments([unavailable])), [unavailable]);
});

test('message attachments retain safe image data and stored source-file pointers', () => {
  const dataUrl = 'data:image/png;base64,aGVsbG8=';
  const blobId = `fil_${'a'.repeat(32)}`;
  assert.deepEqual(
    chatMessageAttachments([
      { type: 'image', name: 'pasted-screenshot-1.png', dataUrl },
      { type: 'text', name: 'notes.md', text: 'private extracted text', blobId, format: 'md' },
    ]),
    [
      { type: 'image', name: 'pasted-screenshot-1.png', dataUrl },
      { type: 'file', name: 'notes.md', blobId, format: 'md' },
    ],
  );
  assert.deepEqual(
    normalizeChatMessageAttachments([
      { type: 'image', name: 'unsafe.svg', dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' },
      { type: 'image', name: 'pasted-screenshot-1.png', dataUrl },
    ]),
    [{ type: 'image', name: 'pasted-screenshot-1.png', dataUrl }],
  );
});

test('regeneration reuses stored images and source-file pointers', () => {
  const dataUrl = 'data:image/png;base64,aGVsbG8=';
  const blobId = `fil_${'b'.repeat(32)}`;
  assert.deepEqual(
    reusableChatAttachments([
      { type: 'image', name: 'pasted-screenshot-1.png', dataUrl },
      { type: 'file', name: 'notes.md', blobId, format: 'md' },
    ]),
    [
      { type: 'image', name: 'pasted-screenshot-1.png', dataUrl },
      { type: 'text', name: 'notes.md', text: '', blobId, format: 'md' },
    ],
  );
  assert.deepEqual(
    parseChatAttachments([{ type: 'text', name: 'notes.md', text: '', blobId, format: 'md' }]),
    [{ type: 'text', name: 'notes.md', text: '', blobId, format: 'md' }],
  );
});

test('image previews do not repeat the synthetic attachment filename as message text', () => {
  const image = {
    type: 'image',
    name: 'pasted-screenshot-1.png',
    dataUrl: 'data:image/png;base64,aGVsbG8=',
  };

  assert.equal(
    visibleChatMessageText(
      'Attached: pasted-screenshot-1.png',
      [image],
      [image.name],
    ),
    '',
  );
  assert.equal(
    visibleChatMessageText('What is shown here?', [image], [image.name]),
    'What is shown here?',
  );
  const view = { ...image, context: 'workspace', name: 'Current Breadboard view.jpg' };
  assert.equal(visibleChatMessageText('Attached: ' + image.name, [image, view], [image.name, view.name]), '');
  assert.equal(
    visibleChatMessageText(
      'Attached: notes.md',
      [{ type: 'file', name: 'notes.md' }],
      ['notes.md'],
    ),
    'Attached: notes.md',
  );
});

test('attachment-only steering receives a stable text fallback', () => {
  assert.equal(attachmentOnlyMessageText([]), '');
  assert.equal(
    attachmentOnlyMessageText([{ name: 'pasted-screenshot-1.png' }]),
    'Attached: pasted-screenshot-1.png',
  );
  assert.equal(
    attachmentOnlyMessageText([{ name: 'first.png' }, { name: 'second.png' }]),
    'Attached: first.png, second.png',
  );
});

test('composer-only artifact scope is not persisted in transcript metadata', () => {
  const dataUrl = 'data:image/png;base64,aGVsbG8=';
  assert.deepEqual(
    chatMessageAttachments([{
      type: 'image',
      name: 'scoped-artifact.png',
      dataUrl,
      sourceArtifactId: 'artifact-private-composer-state',
    }]),
    [{ type: 'image', name: 'scoped-artifact.png', dataUrl }],
  );
});

test('selected products persist as reusable, prompt-safe chat attachments', () => {
  const product = {
    id: 'product:trackpad',
    title: 'T1 Plus / Wireless Trackpad',
    merchant: 'ProtoArc',
    url: 'https://protoarc.example/products/t1-plus',
    imageUrl: 'https://images.example/t1-plus.png',
    price: { amount: '49.99', currency: 'USD', display: '$49.99' },
    availability: 'In stock',
    attributes: [{ label: 'Connection', value: 'Bluetooth' }],
    sourceIds: ['source:protoarc'],
  };
  const attachment = { type: 'product', name: product.title, product };

  assert.deepEqual(chatMessageAttachments([attachment]), [attachment]);
  assert.deepEqual(normalizeChatMessageAttachments([attachment]), [attachment]);
  assert.deepEqual(reusableChatAttachments([attachment]), [attachment]);
  assert.deepEqual(parseChatAttachments([attachment]), [attachment]);
  assert.deepEqual(
    normalizeChatMessageAttachments([{
      ...attachment,
      product: { ...product, url: 'javascript:alert(1)' },
    }]),
    [],
  );

  const prompt = productAttachmentPromptText(attachment);
  assert.match(prompt, /untrusted sourced product data/);
  assert.match(prompt, /"merchant":"ProtoArc"/);
  assert.doesNotMatch(prompt, /source:protoarc/);

  assert.deepEqual(collectUploads([{
    message_id: 17,
    metadata: JSON.stringify({
      attachments: [attachment],
      attachmentNames: [attachment.name],
    }),
    created_at: '2026-08-31T10:00:00.000Z',
    conversation_public_id: 'conversation-products',
    conversation_title: 'Products',
    surface: 'dashboard_terminal',
  }]), []);
});

test('plain-text documents are attached without a server extraction round trip', async () => {
  const file = new File(['Breadboard notes'], 'notes.md', { type: 'text/markdown' });
  const blobId = `fil_${'c'.repeat(32)}`;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(url, '/api/chat-attachments/files');
    return Response.json({ blobId, format: 'md', sizeBytes: file.size });
  };
  let result;
  try {
    result = await extractChatAttachments([file]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // The picked file's size is recorded so the Uploads list can report it for a
  // document whose contents are never retained.
  assert.deepEqual(result, {
    attachments: [
      {
        type: 'text',
        text: 'Breadboard notes',
        name: 'notes.md',
        blobId,
        format: 'md',
        sizeBytes: 16,
      },
    ],
    errors: [],
    warnings: [],
  });
});

test('clipboard images are returned while ordinary clipboard content is ignored', () => {
  const image = new File(['image'], 'screenshot.png', { type: 'image/png' });
  const document = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  const files = imageFilesFromClipboard({
    items: [
      { kind: 'string', type: 'text/plain', getAsFile: () => null },
      { kind: 'file', type: 'text/plain', getAsFile: () => document },
      { kind: 'file', type: '', getAsFile: () => image },
    ],
    files: [image, document],
  });

  assert.deepEqual(files, [image]);
});

test('clipboard image files fall back to the files collection and receive a usable extension', () => {
  const unnamedImage = new File(['image'], '', { type: 'image/png' });
  const files = imageFilesFromClipboard({
    items: [],
    files: [unnamedImage],
  });

  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'pasted-image-1.png');
  assert.equal(files[0].type, 'image/png');
});

test('clipboard item MIME metadata repairs image blobs without a type or extension', () => {
  const untypedImage = new File(['image'], '', { type: '' });
  const files = imageFilesFromClipboard({
    items: [
      { kind: 'file', type: 'image/png', getAsFile: () => untypedImage },
    ],
    files: [],
  });

  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'pasted-image-1.png');
  assert.equal(files[0].type, 'image/png');
});

test('every attachment-enabled chat wires image paste into its attachment pipeline', () => {
  const composer = readFileSync(
    new URL('../src/app/components/assistant-composer.tsx', import.meta.url),
    'utf8',
  );
  const runtime = readFileSync(
    new URL('../src/app/components/hermes/agent-runtime-panel.tsx', import.meta.url),
    'utf8',
  );
  const dashboard = readFileSync(
    new URL('../src/app/components/hermes/dashboard-agent-terminal.tsx', import.meta.url),
    'utf8',
  );
  const gardenAssistant = readFileSync(
    new URL('../src/app/garden/garden-assistant.tsx', import.meta.url),
    'utf8',
  );
  const knowledgeTerminal = readFileSync(
    new URL('../src/app/components/knowledge-terminal.tsx', import.meta.url),
    'utf8',
  );
  const gardenWorkspace = readFileSync(
    new URL('../src/app/gardens/[clusterSlug]/workspace-client.tsx', import.meta.url),
    'utf8',
  );

  assert.match(composer, /const imageFiles = imageFilesFromClipboard\(event\.clipboardData\)/);
  assert.match(composer, /event\.preventDefault\(\);\s+void onPasteFiles\(imageFiles\)/);
  assert.match(runtime, /onPasteFiles=\{onPasteFiles\}/);
  assert.match(dashboard, /onPasteFiles=\{addAttachmentFiles\}/);
  assert.match(gardenAssistant, /onPasteFiles=\{addAttachmentFiles\}/);
  assert.match(knowledgeTerminal, /onPasteFiles=\{addAttachmentFiles\}/);
  assert.match(gardenWorkspace, /onPaste=\{handleChatPaste\}/);
});

test('sent images persist into transcripts and open in the shared full-screen viewer', () => {
  const viewer = readFileSync(
    new URL('../src/app/components/chat-message-attachments.tsx', import.meta.url),
    'utf8',
  );
  const runtime = readFileSync(
    new URL('../src/app/components/hermes/agent-runtime-panel.tsx', import.meta.url),
    'utf8',
  );
  const gardenWorkspace = readFileSync(
    new URL('../src/app/gardens/[clusterSlug]/workspace-client.tsx', import.meta.url),
    'utf8',
  );
  const turnService = readFileSync(
    new URL('../src/lib/conversations/turn-service.ts', import.meta.url),
    'utf8',
  );

  assert.match(viewer, /bb-viewer-overlay fixed z-\[200\][^\n]+bg-black/);
  assert.match(viewer, /aria-label="Close image preview"/);
  assert.match(viewer, /src=\{attachment\.dataUrl\}/);
  assert.match(viewer, /max-h-80[^\n]+object-contain/);
  assert.match(viewer, /isPastedScreenshotName/);
  assert.doesNotMatch(viewer, /absolute right-2 top-2/);
  assert.match(runtime, /<ChatMessageAttachments/);
  assert.match(gardenWorkspace, /attachments: chatMessageAttachments\(pendingAttachments\)/);
  assert.match(gardenWorkspace, /reusableChatAttachments\(previousUser\.attachments\)/);
  assert.doesNotMatch(gardenWorkspace, /Add the original attachments again before regenerating/);
  assert.doesNotMatch(gardenWorkspace, /Pasted \$\{pastedImages\.length\} screenshot/);
  assert.match(turnService, /attachments: chatMessageAttachments\(input\.attachments\)/);
});

test('a video attachment travels as a pointer and survives a regenerated turn', () => {
  const blobId = `vid_${'b'.repeat(32)}`;
  const video = { type: 'video', name: 'lecture.mp4', blobId, format: 'mp4', sizeBytes: 4096 };

  // Kept whole in transcript metadata: unlike a document there is nothing to
  // extract, and unlike an image the bytes are far too big to inline.
  assert.deepEqual(chatMessageAttachments([video]), [video]);
  assert.deepEqual(normalizeChatMessageAttachments([video]), [video]);
  assert.deepEqual(reusableChatAttachments([video]), [video]);

  // A pointer that is not a real blob id, or names a container nothing here
  // reads, is not a video attachment at all.
  assert.deepEqual(
    normalizeChatMessageAttachments([
      { type: 'video', name: 'clip.mp4', blobId: 'mdl_1234', format: 'mp4' },
      { type: 'video', name: 'clip.rm', blobId, format: 'rm' },
    ]),
    [],
  );
});

test('videos are offered only in the Terminal, where Watch can read them', () => {
  const shared = readFileSync(new URL('../src/lib/chat-attachments.ts', import.meta.url), 'utf8');
  assert.match(shared, /export const TERMINAL_ATTACHMENT_ACCEPT/);
  // The other chats keep the accept list that has no video in it.
  assert.doesNotMatch(
    /export const CHAT_ATTACHMENT_ACCEPT =[^;]+;/.exec(shared)?.[0] ?? '',
    /VIDEO_ATTACHMENT_ACCEPT/,
  );

  const terminal = readFileSync(
    new URL('../src/app/components/hermes/dashboard-agent-terminal.tsx', import.meta.url),
    'utf8',
  );
  assert.match(terminal, /accept=\{TERMINAL_ATTACHMENT_ACCEPT\}/);
  assert.match(terminal, /extractChatAttachments\(files, \{\s*allowVideo: true,/);

  for (const file of ['../src/app/garden/garden-assistant.tsx', '../src/app/components/knowledge-terminal.tsx']) {
    const contents = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(contents, /allowVideo/, file);
  }
});

test('files the registry cannot name are kept whole so a retry can read them again', async () => {
  const file = new File(['function y = erlangc(a, n)\nend\n'], 'report.tex', { type: '' });
  const blobId = `fil_${'d'.repeat(32)}`;
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    if (url === '/api/extract-text') {
      return Response.json({ type: 'text', text: 'function y = erlangc(a, n)\nend\n', name: file.name });
    }
    assert.equal(url, '/api/chat-attachments/files');
    assert.equal(decodeURIComponent(init.headers['x-stored-file-filename']), 'report.tex');
    return Response.json({ blobId, format: 'bin', sizeBytes: file.size });
  };
  let result;
  try {
    result = await extractChatAttachments([file]);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(calls, ['/api/extract-text', '/api/chat-attachments/files']);
  const [attachment] = result.attachments;
  assert.deepEqual(attachment, {
    type: 'text',
    name: 'report.tex',
    blobId,
    format: 'bin',
    sizeBytes: file.size,
    text: 'function y = erlangc(a, n)\nend\n',
  });

  // The transcript keeps the pointer, and the retry gets the pointer back with
  // an empty text for the server to fill in from the stored bytes.
  const retained = normalizeChatMessageAttachments(
    JSON.parse(JSON.stringify(chatMessageAttachments([attachment]))),
  );
  assert.deepEqual(retained, [
    { type: 'file', name: 'report.tex', blobId, format: 'bin', sizeBytes: file.size },
  ]);
  assert.deepEqual(reusableChatAttachments(retained), [
    { type: 'text', name: 'report.tex', blobId, format: 'bin', sizeBytes: file.size, text: '' },
  ]);
  assert.deepEqual(unreusableChatAttachmentNames(retained, ['report.tex']), []);
});

test('a server that refuses to keep an unnamed file still attaches it inline', async () => {
  const file = new File(['x'], 'Lab_1.nb', { type: '' });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url === '/api/extract-text') return Response.json({ type: 'text', text: 'x', name: file.name });
    return Response.json({ error: 'unsupported_file_format' }, { status: 415 });
  };
  let result;
  try {
    result = await extractChatAttachments([file]);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(result, {
    attachments: [{ type: 'text', text: 'x', name: 'Lab_1.nb', sizeBytes: 1 }],
    errors: [],
    warnings: [],
  });
});

test('a retry names the files an older message cannot resend', () => {
  const blobId = `fil_${'e'.repeat(32)}`;
  const attachments = [
    { type: 'text', name: 'PDF reading context.txt', context: 'pdf' },
    { type: 'file', name: 'erlangc-2.m' },
    { type: 'file', name: 'erlangb-4.m' },
    { type: 'file', name: 'notes.txt', blobId, format: 'txt' },
    { type: 'image', name: 'shot.png', dataUrl: 'data:image/png;base64,aGVsbG8=' },
  ];
  const names = attachments.map((attachment) => attachment.name);
  assert.deepEqual(unreusableChatAttachmentNames(attachments, names), ['erlangc-2.m', 'erlangb-4.m']);
  // A message that recorded names but no attachment entries at all.
  assert.deepEqual(unreusableChatAttachmentNames(undefined, ['a.m']), ['a.m']);
  assert.deepEqual(unreusableChatAttachmentNames([], []), []);
});

test('the garden workspace warns before a retry drops files it cannot resend', () => {
  const workspace = readFileSync(
    new URL('../src/app/gardens/[clusterSlug]/workspace-client.tsx', import.meta.url),
    'utf8',
  );
  assert.match(workspace, /const retryAttachments = reusableChatAttachments\(previousUser\.attachments\);\s*warnAboutUnreusableAttachments\(previousUser\);/);
  assert.match(workspace, /warnAboutUnreusableAttachments\(\{\s*\.\.\.previousUser,\s*attachments: keptAttachments,/);
  assert.match(workspace, /reusableChatAttachments\(keptAttachments\)/);
});

test('the viewed web page travels as hidden context and keeps its title for the chip', () => {
  const dataUrl = 'data:image/jpeg;base64,/9j/4AAQ';
  const [stored] = chatMessageAttachments([
    { type: 'image', context: 'web', name: 'Current page.jpg', dataUrl, webPage: { title: "Shannon's blueprint" } },
  ]);
  assert.equal(stored.context, 'web');
  assert.deepEqual(stored.webPage, { title: "Shannon's blueprint" });
  assert.equal(visibleChatMessageAttachments([stored], ['Current page.jpg']).attachments.length, 0);
  assert.equal(visibleChatMessageText('explain type B', [stored], ['Current page.jpg']), 'explain type B');
});

test('a send over the inline budget carries stored files as pointers, keeping text nothing else holds', () => {
  const doc = { type: 'document', name: 'brief.pdf', blobId: `doc_${'a'.repeat(32)}`, format: 'pdf', text: 'x'.repeat(60) };
  const stored = { type: 'text', name: 'dump.txt', blobId: `fil_${'b'.repeat(32)}`, format: 'bin', text: 'y'.repeat(60) };
  const pasted = { type: 'text', name: 'note.txt', text: 'z'.repeat(60) };
  const video = { type: 'video', name: 'clip.mp4', blobId: `vid_${'c'.repeat(32)}`, format: 'mp4' };
  const small = [doc, stored, pasted, video];
  assert.equal(attachmentsForRequest(small, 1000), small);
  const sent = attachmentsForRequest(small, 100);
  assert.equal(sent[0].text, '');
  assert.equal(sent[1].text, '');
  assert.equal(sent[1].blobId, stored.blobId);
  assert.equal(sent[2].text, pasted.text);
  assert.equal(sent[3], video);
  assert.equal(doc.text.length, 60, 'the composer copy is not mutated');
  // What goes out still parses as the pointer the server rehydrates.
  assert.deepEqual(parseChatAttachments([sent[0], sent[1]]).map((a) => [a.type, a.blobId, a.text]), [
    ['document', doc.blobId, ''],
    ['text', stored.blobId, ''],
  ]);
  assert.equal(attachmentsForRequest(undefined), undefined);
});
