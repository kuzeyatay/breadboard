import { attachmentOrderManifest, productAttachmentPromptText, type ChatAttachment } from "../chat-attachments.ts";
import { modelAttachmentPromptText } from "../model-attachments.ts";

export function hermesPromptText(
  text: string,
  attachments: ChatAttachment[] | undefined,
): string {
  const list = attachments ?? [];
  // "The third screenshot" or "the second pdf" must resolve to the file in
  // that position. The blocks below and the separately-attached images carry
  // names but not places in the row, so the row itself is spelled out.
  const manifest = attachmentOrderManifest(list);
  const blocks = list.flatMap((attachment, index) => {
    const position = manifest ? ` position="${index + 1}"` : "";
    // A document reads the same way as a text file here — its `text` is the
    // structured reading rather than a flattened one, so tables arrive as
    // tables and equations as LaTeX.
    if (attachment.type === "text" || attachment.type === "document") {
      // Frame only the automatic reader's extracted file. Never deduplicate
      // the live page, a user-supplied upload, or an indexed source pointer.
      // The byte length lets the wire projection handle literal closing tags
      // in source text. The persisted turn always includes the full reading.
      const reader = attachment.type === "document" && attachment.context === "pdf" &&
        attachment.format === "pdf" && attachment.text.length >= 2_048
        ? ` reader_pdf_bytes="${new TextEncoder().encode(attachment.text).length}"` : "";
      return [
        [
          `<breadboard_attachment name=${JSON.stringify(attachment.name)}${position}${reader}>`,
          attachment.text,
          "</breadboard_attachment>",
        ].join("\n"),
      ];
    }
    if (attachment.type === "product") {
      return [
        [
          `<breadboard_attachment name=${JSON.stringify(attachment.name)} kind="product"${position}>`,
          productAttachmentPromptText(attachment),
          "</breadboard_attachment>",
        ].join("\n"),
      ];
    }
    // A mesh has no text, so what was measured from it stands in for one.
    // Without this the model is told a filename and nothing else.
    if (attachment.type === "model") {
      return [
        [
          `<breadboard_attachment name=${JSON.stringify(attachment.name)} kind="3d-model"${position}>`,
          modelAttachmentPromptText(attachment),
          "</breadboard_attachment>",
        ].join("\n"),
      ];
    }
    return [];
  });
  const sections = [...(manifest ? [manifest] : []), ...blocks];
  return sections.length > 0 ? `${text}\n\n${sections.join("\n\n")}` : text;
}
