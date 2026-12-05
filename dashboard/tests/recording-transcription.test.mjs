import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

import {
  MAX_RECORDING_BYTES,
  RECORDING_ACCEPT_ATTR,
  RECORDING_FILENAME_HEADER,
  RECORDING_SEGMENT_SECONDS,
  TRANSCRIBABLE_EXTENSIONS,
  VOICEBOX_AUDIO_EXTENSIONS,
  describeRecordingProgress,
  encodeRecordingEvent,
  formatRecordingSize,
  isTranscribableRecording,
  isVideoRecording,
  isVoiceboxReadable,
  joinTranscriptSegments,
  readRecordingEvents,
  recordingExtension,
} from "../src/lib/speech/recording-upload.ts";

const source = (relativePath) => fs.readFileSync(new URL(relativePath, import.meta.url), "utf8");

const dictation = source("../src/app/components/speech-dictation-button.tsx");
const uploadRoute = source("../src/app/api/speech/transcribe-upload/route.ts");
const pipeline = source("../src/lib/speech/recording-transcription.ts");
const mediaWorker = source("../scripts/runtime-v2-speech-media-executor.mjs");

function loadRecordingModule(text, dependencies) {
  const { outputText } = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const exports = {};
  const require = createRequire(import.meta.url);
  vm.runInNewContext(outputText, { exports, require: name => Object.hasOwn(dependencies, name)
    ? dependencies[name] : require(name), TextEncoder, Request, Response, ReadableStream, TransformStream,
    FormData, Blob, AbortController, AbortSignal });
  return exports;
}

test("cancelling the recording response stops transcription and removes its workspace", async () => {
  const release = Promise.withResolvers();
  const cleaned = Promise.withResolvers();
  const request = new Request("http://localhost/api/speech/transcribe-upload", {
    method: "POST", body: "recording fixture", headers: { [RECORDING_FILENAME_HEADER]: "note.wav" },
  });
  let workerSignal;
  const workspace = { directory: "private-fixture", filePath: "private-fixture/note.wav" };
  const dependencies = {
    "@/lib/server-auth": { requireUserId: async () => "fixture", RouteError: Error, routeErrorResponse: error => { throw error; } },
    "@/lib/speech/settings": { getSpeechSettings: () => ({ enabled: true, speechProvider: "local" }) },
    "@/lib/speech/recording-upload": { MAX_RECORDING_BYTES, RECORDING_FILENAME_HEADER, isTranscribableRecording, encodeRecordingEvent },
    "@/lib/speech/recording-transcription": {
      storeUploadedRecording: async () => workspace,
      async transcribeStoredRecording({ signal }) {
        workerSignal = signal;
        signal.addEventListener("abort", () => release.resolve("cancelled"), { once: true });
        return release.promise;
      },
      async discardRecording(directory) { assert.equal(directory, workspace.directory); cleaned.resolve(); },
    },
  };
  const route = loadRecordingModule(uploadRoute, dependencies);
  const response = await route.POST(request);
  const reader = response.body.getReader();
  try {
    assert.equal(JSON.parse(new TextDecoder().decode((await reader.read()).value)).stage, "preparing");
    const cancellation = reader.cancel("browser closed");
    assert.equal(request.signal.aborted, false);
    assert.equal(workerSignal.aborted, true);
    await cancellation;
    await cleaned.promise;
  } finally {
    release.resolve("finished");
    reader.releaseLock();
  }
});

test("the local provider streams an unsegmented recording and interrupted uploads discard their files", async t => {
  const temporary = await fsp.mkdtemp(path.join(os.tmpdir(), "recording-stream-test-"));
  t.after(() => fsp.rm(temporary, { recursive: true, force: true }));
  class RouteError extends Error { constructor(status, message) { super(message); this.status = status; } }
  const bytes = Buffer.alloc(256 * 1024, 17);
  const opened = [];
  let cleanedSegments = false;
  const recording = loadRecordingModule(pipeline, {
    "server-only": {}, "node:os": { tmpdir: () => temporary },
    "node:fs": { ...fs, openAsBlob: async (...args) => { opened.push(args[0]); return fs.openAsBlob(...args); } },
    "node:fs/promises": { ...fsp, readFile() { throw new Error("Recording was read in full"); } },
    "@/lib/server-auth": { RouteError },
    "./voicebox-response.ts": loadRecordingModule(source("../src/lib/speech/voicebox-response.ts"), {
      "@/lib/server-auth": { RouteError },
    }),
    "../runtime-v2/speech-media-job.ts": { segmentRecordingViaRuntime: async () => ({
      available: false, parts: [], cleanup() { cleanedSegments = true; },
    }) },
    "./recording-upload.ts": { MAX_RECORDING_BYTES, isVoiceboxReadable, recordingExtension, joinTranscriptSegments },
    "./elevenlabs.ts": {}, "./web-speech.ts": {},
    "./voicebox-client.ts": { async voiceboxFetch(url, options) {
      assert.equal(url, "/transcribe");
      const file = options.body.get("file");
      assert.equal(file.type, "audio/wav");
      assert.equal(file.size, bytes.length);
      let total = 0;
      for await (const chunk of file.stream()) {
        assert.deepEqual(Buffer.from(chunk), bytes.subarray(total, total + chunk.length));
        total += chunk.length;
      }
      assert.equal(total, bytes.length);
      return Response.json({ text: "transcript fixture" });
    } },
  });
  const signal = new AbortController().signal;
  const workspace = await recording.storeUploadedRecording(new Response(bytes).body, "note.wav", signal);
  try {
    const text = await recording.transcribeStoredRecording({ speechProvider: "local", runtimeScope: { userId: "fixture" },
      workspace, filename: "note.wav", model: "fixture", language: null, signal, onEvent() {} });
    assert.equal(text, "transcript fixture");
    assert.deepEqual(opened, [workspace.filePath]);
    assert.equal(cleanedSegments, true);
  } finally { await recording.discardRecording(workspace.directory); }

  const abort = new AbortController();
  const started = Promise.withResolvers();
  const body = new ReadableStream({
    pull() { started.resolve(); return new Promise(() => {}); },
  }, { highWaterMark: 0 });
  const upload = recording.storeUploadedRecording(body, "interrupted.wav", abort.signal);
  await started.promise;
  abort.abort();
  await assert.rejects(upload, error => error.status === 499);
  assert.deepEqual(await fsp.readdir(temporary), []);
});
const selectionMenu = source("../src/app/components/chat-text-selection-ui.tsx");
const globals = source("../src/app/globals.css");

test("the picker offers recordings a phone or a laptop actually produces", () => {
  assert.ok(isTranscribableRecording("standup.m4a"));
  assert.ok(isTranscribableRecording("Lecture 3 — Fourier.MP4"));
  assert.ok(isTranscribableRecording("C:\\Users\\me\\Voice Memos\\note.wav"));
  // A name with dots in it keeps its real extension.
  assert.equal(recordingExtension("2026.07.19 talk.mov"), ".mov");
  assert.equal(recordingExtension("noextension"), "");

  assert.ok(!isTranscribableRecording("slides.pdf"));
  assert.ok(!isTranscribableRecording("notes.txt"));
  assert.ok(!isTranscribableRecording(""));

  // Wildcards catch what a phone offers; the explicit list catches what it
  // hands over with an empty or invented MIME type.
  assert.ok(RECORDING_ACCEPT_ATTR.includes("audio/*"));
  assert.ok(RECORDING_ACCEPT_ATTR.includes("video/*"));
  for (const extension of TRANSCRIBABLE_EXTENSIONS) {
    assert.ok(RECORDING_ACCEPT_ATTR.includes(extension), `${extension} is not offered`);
  }
});

test("only the containers Voicebox decodes itself may skip the converter", () => {
  for (const extension of VOICEBOX_AUDIO_EXTENSIONS) {
    assert.ok(isVoiceboxReadable(`memo${extension}`), `${extension} should pass through`);
  }
  assert.ok(!isVoiceboxReadable("clip.mp4"));
  assert.ok(!isVoiceboxReadable("clip.mkv"));
  assert.ok(isVideoRecording("clip.mp4"));
  assert.ok(!isVideoRecording("clip.mp3"));
});

test("parts are stitched back into one transcript, not concatenated blindly", () => {
  assert.equal(
    joinTranscriptSegments(["  So the first thing  ", "is the boundary condition."]),
    "So the first thing is the boundary condition.",
  );
  // A silent part contributes nothing rather than a double space.
  assert.equal(joinTranscriptSegments(["one", "   ", "two"]), "one two");
  assert.equal(joinTranscriptSegments([]), "");
  assert.equal(joinTranscriptSegments(["", ""]), "");
});

test("progress survives arriving one byte at a time", () => {
  const events = [
    { stage: "preparing" },
    { stage: "extracting" },
    { stage: "transcribing", part: 1, parts: 3 },
    { stage: "done", text: "line one\nline two" },
  ];
  const wire = events.map(encodeRecordingEvent).join("");

  // Whole stream at once.
  assert.deepEqual(readRecordingEvents(wire), { events, rest: "" });

  // Split anywhere: nothing is lost and nothing is seen twice.
  const seen = [];
  let buffer = "";
  for (const character of wire) {
    buffer += character;
    const parsed = readRecordingEvents(buffer);
    buffer = parsed.rest;
    seen.push(...parsed.events);
  }
  assert.deepEqual(seen, events);
  assert.equal(buffer, "");

  // A transcript containing newlines survives the line framing.
  assert.equal(seen.at(-1).text, "line one\nline two");
});

test("a garbled progress line costs a tick, never the transcript", () => {
  const parsed = readRecordingEvents('{"stage":"prep\n{"stage":"done","text":"hello"}\n');
  assert.deepEqual(parsed.events, [{ stage: "done", text: "hello" }]);
  assert.equal(parsed.rest, "");
  // A line still in flight is handed back rather than guessed at.
  assert.deepEqual(readRecordingEvents('{"stage":"done"'), {
    events: [],
    rest: '{"stage":"done"',
  });
});

test("every stage says something a person can read", () => {
  assert.match(describeRecordingProgress({ stage: "preparing" }), /recording/i);
  assert.match(describeRecordingProgress({ stage: "extracting" }), /audio/i);
  assert.equal(
    describeRecordingProgress({ stage: "transcribing", part: 2, parts: 7 }),
    "Transcribing part 2 of 7.",
  );
  // One part is not "part 1 of 1" — that reads like something went wrong.
  assert.equal(
    describeRecordingProgress({ stage: "transcribing", part: 1, parts: 1 }),
    "Transcribing.",
  );
  assert.match(describeRecordingProgress({ stage: "waiting-for-model", model: "small" }), /small/);
  assert.equal(describeRecordingProgress({ stage: "error", error: "No sound track." }), "No sound track.");

  assert.equal(formatRecordingSize(3 * 1024 * 1024 * 1024), "3.0 GB");
  assert.equal(formatRecordingSize(12 * 1024 * 1024), "12 MB");
  assert.equal(formatRecordingSize(900), "1 KB");
});

test("the microphone offers its options in the same clothes as the highlight menu", () => {
  // Same card: paper-raised, hairline border, rounded, the shared drop shadow.
  const highlightCard =
    /rounded-xl border border-\[var\(--line\)\] bg-\[var\(--paper-raised\)\] p-1 shadow-\[0_12px_34px_rgba\(45,48,40,0\.2\)\]/;
  assert.match(selectionMenu, highlightCard);
  assert.match(dictation, highlightCard);
  assert.match(dictation, /role="menu"/);
  assert.match(dictation, /aria-haspopup="menu"/);
  assert.match(dictation, /aria-expanded=\{menuOpen\}/);

  // The three ways to use the voice model.
  assert.match(dictation, /title="Dictate live"/);
  assert.match(dictation, /title="Transcribe a recording"/);
  assert.match(dictation, /title="Talk to the assistant"/);
  // Voice mode is only offered where the host can hold a conversation.
  const voiceAction = dictation.match(/\{onOpenVoiceMode \? \(([\s\S]*?)\) : null\}/)?.[1] ?? "";
  assert.match(voiceAction, /<MicrophoneMenuItem\s+title="Talk to the assistant"/);

  // Dismissed the way the highlight menu is, and the shell wraps the button so
  // tapping the microphone again toggles instead of closing twice.
  assert.match(dictation, /document\.addEventListener\("pointerdown", closeOnOutsidePointer\)/);
  assert.match(dictation, /event\.key === "Escape"/);
  assert.match(dictation, /const target = event\.target as Node/);
  assert.match(dictation, /!shellRef\.current\?\.contains\(target\) && !voiceContextMenuRef\.current\?\.contains\(target\)/);
  assert.match(dictation, /<div\s+ref=\{shellRef\}/);
});

test("live dictation expands into accessible pause, level, and stop controls", () => {
  assert.match(dictation, /data-dictation-active=\{dictationActive\}/);
  const controls = source("../src/app/components/dictation-live-control.tsx");
  assert.match(dictation, /<DictationLiveControl active=\{dictationActive\} paused=\{state === "paused"\}\s+onPause=\{toggleRecordingPause\} onStop=\{stopRecording\}/);
  assert.match(controls, /aria-label=\{paused \? 'Resume dictation' : 'Pause dictation'\}/);
  assert.match(controls, /aria-label=\{[^}]*'Live microphone level'\}/);
  assert.match(controls, /aria-label="Stop dictation"/);
  assert.match(dictation, /recorder\.pause\(\)/);
  assert.match(dictation, /recorder\.resume\(\)/);
  assert.match(dictation, /paintDictationLevel\(Math\.sqrt\(energy \/ input\.length\)\)/);

  // The anchored transition uses compositor properties, remains interruptible,
  // and becomes a quiet opacity change when reduced motion is requested.
  const liveControl = globals.match(/\.dictation-live-control \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(liveControl, /opacity:/);
  assert.match(liveControl, /transform:/);
  assert.doesNotMatch(liveControl, /transition:\s*all/);
  assert.match(globals, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.dictation-live-control/);
});

test("a chosen recording is streamed, not loaded into the tab", () => {
  assert.match(dictation, /accept=\{RECORDING_ACCEPT_ATTR\}/);
  // The File itself is the body: no arrayBuffer(), no FormData, nothing that
  // would put a two-gigabyte lecture in this tab's heap.
  assert.match(dictation, /body: file,/);
  assert.doesNotMatch(dictation, /file\.arrayBuffer\(\)/);
  // The name rides in a header because the body is the file itself, and both
  // sides read that header name from the same constant.
  assert.equal(RECORDING_FILENAME_HEADER, "x-recording-filename");
  assert.match(dictation, /\[RECORDING_FILENAME_HEADER\]: encodeURIComponent\(file\.name\)/);
  assert.match(uploadRoute, /request\.headers\.get\(RECORDING_FILENAME_HEADER\)/);
  // Picking the same file twice in a row has to fire again.
  assert.match(dictation, /event\.target\.value = "";/);
  // The wait is cancellable and reports where it is.
  assert.match(dictation, /uploadAbortRef\.current\?\.abort\(\)/);
  assert.match(dictation, /describeRecordingProgress/);
  assert.match(dictation, /setUploadStatus/);
  // A file transcript lands in the composer the same way dictation's does.
  assert.match(dictation, /replaceDictationPreview\(valueRef\.current, "", transcript\)/);
});

test("the route streams progress and never parses the upload as a form", () => {
  assert.match(uploadRoute, /export async function POST/);
  assert.match(uploadRoute, /storeUploadedRecording\(request\.body, filename, request\.signal\)/);
  assert.doesNotMatch(uploadRoute, /request\.formData\(\)/);
  assert.match(uploadRoute, /application\/x-ndjson/);
  assert.match(uploadRoute, /new ReadableStream/);
  // Speech being off, an unreadable file and an oversized one are real status
  // codes, decided before a byte of the body is read.
  assert.match(uploadRoute, /throw new RouteError\(409/);
  assert.match(uploadRoute, /throw new RouteError\(415/);
  assert.match(uploadRoute, /throw new RouteError\(413/);
  // A failure after the headers are gone can only be an event.
  assert.match(uploadRoute, /send\(\{\s*stage: "error"/);
  assert.match(uploadRoute, /await discardRecording\(workspace\.directory\)/);
});

test("long recordings are cut into parts the local model can chew", () => {
  assert.equal(RECORDING_SEGMENT_SECONDS, 300);
  assert.equal(MAX_RECORDING_BYTES, 2 * 1024 * 1024 * 1024);

  // Mono 16 kHz PCM is what Whisper wants; -vn drops the picture so a video
  // costs no more than the audio inside it.
  const recordingSegment = mediaWorker.match(
    /case "recording-segments": \{[\s\S]*?case "video-source-inspect":/,
  )?.[0] ?? "";
  assert.match(recordingSegment, /"-vn"/);
  assert.match(recordingSegment, /"-ac", "1"/);
  assert.match(recordingSegment, /"-ar", "16000"/);
  assert.match(recordingSegment, /"-f", "segment"/);
  assert.match(recordingSegment, /"-segment_time", "300"/);
  // Segmenting needs no duration probe: the parts on disk are the count.
  assert.doesNotMatch(recordingSegment, /ffprobe/);

  // The upload is written through, never buffered whole.
  assert.match(pipeline, /createWriteStream/);
  assert.match(pipeline, /written > MAX_RECORDING_BYTES/);
  assert.match(pipeline, /RouteError\(413/);

  // Voicebox answers 202 while it downloads a model — the same wait dictation
  // does, bounded so a broken download cannot hang the request forever.
  assert.match(pipeline, /response\.status === 202/);
  assert.match(pipeline, /MODEL_DOWNLOAD_WAIT_MS/);
  assert.match(pipeline, /stage: "waiting-for-model"/);

  // Without ffmpeg the plain audio containers still work, and everything else
  // says why instead of handing Voicebox a video.
  assert.match(pipeline, /isVoiceboxReadable\(filename\)/);
  assert.match(pipeline, /No ffmpeg was found/);

  // The temporary workspace goes away whatever happens.
  assert.match(pipeline, /export async function discardRecording/);
  assert.match(pipeline, /recursive: true, force: true/);
});
