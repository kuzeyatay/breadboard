import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function source(path) {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const dialog = source("../src/app/components/attachment-preview-dialog.tsx");
const sentAttachments = source("../src/app/components/chat-message-attachments.tsx");
const composer = source("../src/app/components/assistant-composer.tsx");
const garden = source("../src/app/gardens/[clusterSlug]/workspace-client.tsx");

test("attachment previews keep the conversation open for PDF and media", () => {
  assert.match(dialog, /source\.kind === "pdf"[\s\S]*?<iframe/);
  assert.match(dialog, /source\.kind === "audio"[\s\S]*?<BreadboardAudioPlayer/);
  assert.match(dialog, /<BreadboardVideoPlayer/);
  assert.match(dialog, /DialogPrimitive\.Portal/);
  assert.match(dialog, /Close attachment preview/);
});

test("audio previews use the Breadboard transport and start closed and paused", () => {
  const player = source("../src/app/components/breadboard-audio-player.tsx");
  const audioBranch = dialog.slice(
    dialog.indexOf('source.kind === "audio" ? ('),
    dialog.indexOf('source.playable === false ? ('),
  );

  assert.match(dialog, /<DialogPrimitive\.Root open=\{open\} onOpenChange=\{handleOpenChange\}>/);
  assert.match(dialog, /<BreadboardAudioPlayer[\s\S]*?src=\{source\.href\}[\s\S]*?label=\{source\.name\}/);
  assert.doesNotMatch(dialog, /<ReclaimingAudio/);
  assert.doesNotMatch(audioBranch, /autoPlay/);
  assert.match(player, /data-breadboard-audio-player/);
  assert.match(player, /className=\{styles\.scrubber\}/);
  assert.match(player, /preload="metadata"/);
  assert.doesNotMatch(player, /autoPlay/);
});

test("attachment previews reject detached pointer click replays", () => {
  assert.match(dialog, /const pointerActivationAtRef = useRef<number \| null>\(null\)/);
  assert.match(dialog, /onPointerDown=\{\(event\) => \{[\s\S]*?pointerActivationAtRef\.current = event\.timeStamp/);
  assert.match(dialog, /event\.detail === 0 \|\|[\s\S]*?pointerActivationDelay <= 1_000/);
  assert.match(dialog, /if \(!hasDirectActivation\) event\.preventDefault\(\)/);
  assert.match(dialog, /dialogState\.sourceIdentity === sourceIdentity && dialogState\.open/);
});

test("PDF and video have a context menu while audio deliberately does not", () => {
  // A plain file has no page or player to open elsewhere either.
  assert.match(dialog, /source\.kind === "audio"(?: \|\| source\.kind === "file")? \? \([\s\S]*?trigger[\s\S]*?: \([\s\S]*?<PreviewContextMenu/);
  assert.match(dialog, /Open \{label\} in new tab/);
  assert.match(dialog, /Open \{label\} in new window/);
});

test("selected and sent chat files use the same preview dialog", () => {
  assert.match(composer, /<AttachmentPreviewDialog[\s\S]*?kind: 'audio'/);
  assert.match(composer, /kind: 'video'/);
  // A selected document is a page-miniature card that opens the same popup.
  assert.match(composer, /<ComposerDocumentCard[\s\S]*?documentPreviewSource\(/);
  assert.match(sentAttachments, /sourceAttachments\s*=\s*\[\]/);
  assert.match(sentAttachments, /documentPreviewSource\(attachment\)[\s\S]*?<MessageDocumentCard/);
  assert.match(sentAttachments, /kind: "audio"/);
  // A sent video is an inline card like a pasted YouTube link, playing every
  // format: Matroska and AVI through their converted MP4 copy.
  assert.match(sentAttachments, /<ChatVideoAttachmentCard/);
  assert.match(sentAttachments, /playbackHref=\{chatVideoPlaybackHref\(/);
});

test("Garden focus chips reconnect saved source slugs to PDF and media URLs", () => {
  assert.match(garden, /function gardenChatSourceAttachment\(/);
  assert.match(garden, /\/gardens\/\$\{encodeURIComponent\(clusterSlug\)\}\/pdf\//);
  assert.match(garden, /\/api\/gardens\/\$\{encodeURIComponent\(clusterSlug\)\}\/media\//);
  // Only the sources still attached to the draft.
  assert.match(garden, /sourceAttachments=\{focusedSourceAttachments(?:\.filter\(\(source\) => stillAttached\(source\.name\)\))?\}/);
  // A checked source sits in the composer as a document card that opens the
  // same preview, and removing the card unchecks the source.
  assert.match(garden, /<ComposerDocumentCard[\s\S]*?source=\{preview \?[\s\S]*?onRemove=\{\(\) => toggleSelectedDocument\(doc\.slug\)\}/);
});
