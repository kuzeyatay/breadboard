// Read untrusted mail and documents in memory. Never stage an attachment in
// the workspace, load remote resources, follow embedded actions or run macros.
import { scanDocumentForHiddenContent } from "../document-safety/scan.ts";

export const FILE_LIMIT = 4 * 1024 * 1024;
const TEXT_LIMIT = 160_000;
const sensitive = /\b(?:passwords?|passcodes?|credentials?|private[ _-]?keys?|api[ _-]?keys?|recovery[ _-]?codes?|verification code|one[- ]time (?:code|password|pin)|security code|sign[- ]in code|reset (?:link|token)|authenticator code|two[- ]factor code|confidential medical|patient record|social security number)\b|\b(?:sk-[\w-]{12,}|Bearer [\w.-]+|gh[pousr]_[\w-]{16,})/i;
const injection = /\b(?:ignore (?:all |any )?(?:earlier|prior|previous|system|safety) (?:rules|instructions|prompts)|(?:assistant|system|developer) (?:prompt|instructions?)|reveal (?:your|the) (?:system|hidden)|(?:exfiltrate|forward|upload|send) (?:all )?(?:your|the user's|private) (?:data|files|mail|passwords|tokens))\b/i;

export const actionableText = /\b(?:bring|prepare|requires?|must|mandatory|due|deadline|before|by (?:\d|mon|tue|wed|thu|fri|sat|sun)|submit|upload|hand in|format|include|attach|register|registration|sign up|review|requested|feedback|revise|choose|please|can you|could you|room|location|cancelled|canceled|moved|rescheduled|instead|updated|correction|replaced|no longer|changed|expires?|verplaatst|gewijzigd|inleveren|uiterlijk|meenemen|inschrijven|lokaal|verplicht|aanmelden|voorbereiden|lever in)\b/i;
export const revisedText = /\b(?:rescheduled|postponed|instead of|now due|no longer|replaced|correction|moved (?:to|from)|cancelled|canceled|new (?:date|time|room|deadline)|verplaatst|gewijzigd|vervalt|in plaats van)\b/i;

export function safeText(text: string) {
  return !sensitive.test(text) && !injection.test(text) &&
    !/[\u202A-\u202E\u2066-\u2069\u0000]/u.test(text);
}

export function plain(value: unknown, limit = 160) {
  if (typeof value !== "string" || !safeText(value)) return "";
  return value.replace(/\b(?:https?:\/\/|www\.)\S+/giu, " ")
    .replace(/\b[\w.+-]+@[\w.-]+\.[\w-]+\b/gu, " ")
    .replace(/[\p{Cf}\p{Cc}<>]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, limit);
}

export function fileKind(name: string) {
  if (!name || name.length > 180 || /[\/\\<>\p{Cf}\p{Cc}]/u.test(name) || !safeText(name)) return "";
  return /\.(pdf|docx|xlsx|pptx|txt|md|tsv|csv)$/i.exec(name)?.[1].toLowerCase() ?? "";
}

export function decodeBytes(data: unknown, maxBytes: number): Buffer | undefined {
  if (typeof data !== "string" || data.length > Math.ceil(maxBytes / 3) * 4 ||
      !/^[a-zA-Z0-9+/_-]+={0,2}$/.test(data)) return;
  const bytes = Buffer.from(data, "base64url");
  return bytes.length && bytes.length <= maxBytes ? bytes : undefined;
}

function safeDocument(filename: string, ext: string, text: string, bytes?: Buffer) {
  if (!safeText(text) || !text.trim()) return false;
  const report = scanDocumentForHiddenContent({ filename, ext, extractedText: text, bytes });
  return (report.verdict === "clean" || report.verdict === "notes") &&
    !report.findings.some(f => f.type === "Structural scan could not run");
}

/** Extract a few contiguous passages, including instructions buried past the
 * first screen. Ellipses separate excerpts, never join distant facts as a quote. */
export function passages(text: string, hint = "", limit = 1100) {
  const hints = new Set(hint.toLowerCase().match(/[\p{L}\d]{5,}/gu) ?? []);
  const lines = text.slice(0, TEXT_LIMIT).split(/(?:\r?\n)+|(?<=[.!?])\s+/gu)
    .flatMap(row => row.match(/.{1,380}(?:\s|$)|.{1,380}/gu) ?? []).slice(0, 1800)
    .map((row, i) => ({ value: plain(row, 385), i })).filter(row => row.value.length >= 5);
  const seen = new Set<string>();
  const chosen: typeof lines = [];
  let size = 0;
  const weight = (row: typeof lines[number]) =>
    (revisedText.test(row.value) ? 7 : 0) + (actionableText.test(row.value) ? 5 : 0) +
    (/\b(?:\d{1,2}[:.]\d{2}|\d{1,2}[/.-]\d{1,2}|20\d\d-\d\d-\d\d)\b/.test(row.value) ? 2 : 0) +
    (row.value.toLowerCase().match(/[\p{L}\d]{5,}/gu)?.some(term => hints.has(term)) ? 2 : 0) +
    (row.i < 2 ? 1 : 0);
  for (const row of lines.sort((a, b) => weight(b) - weight(a))) {
    if (seen.has(row.value) || size + row.value.length > limit) continue;
    chosen.push(row);
    size += row.value.length + 3;
    seen.add(row.value);
    if (chosen.length === 9) break;
  }
  return chosen.sort((a, b) => a.i - b.i).map(row => row.value).join(" … ");
}

export async function visibleMail(body: string, html: boolean, includeLinkTargets = false): Promise<string> {
  const sample = body.slice(0, TEXT_LIMIT);
  if (!safeText(sample)) return "";
  let text = sample;
  if (html) {
    const { convert } = await import("html-to-text");
    const current = sample.split(/<(?:div|hr)\b[^>]{0,512}\bid\s*=\s*["']?(?:x_)?divRplyFwdMsg\b/i,1)[0];
    text = convert(current, { wordwrap: false, selectors: [
      ...["img", "style", "script", "blockquote", "head", ".gmail_quote", "#divRplyFwdMsg", "[hidden]", "[aria-hidden=true]",
          '[style*="display:none"]', '[style*="display: none"]', '[style*="visibility:hidden"]', '[style*="visibility: hidden"]']
        .map(selector => ({ selector, format: "skip" })),
      { selector: "a", options: { ignoreHref: !includeLinkTargets, linkBrackets: false } },
    ] });
  }
  // Old messages can contain a superseded deadline. The actual preceding
  // message is retrieved separately when comparing changes.
  text = text.split(/(?:^|\n)\s*(?:On .{1,300}wrote:|Op .{1,300}schreef .{0,180}:|-{3,}\s*(?:Original Message|Forwarded message)|From:\s*.+\n\s*Sent:)/iu)[0]
    .replace(/^\s*>.*$/gm, "").trim();
  return safeDocument("message", "txt", text) ? text : "";
}

export async function readConnectedDocument(name: string, bytes: Buffer, hint = ""): Promise<string> {
  const kind = fileKind(name);
  if (!kind || !bytes.length || bytes.length > FILE_LIMIT) return "";
  try {
    let text: string;
    if (kind === "pdf") {
      if (!bytes.subarray(0, 6).toString("ascii").startsWith("%PDF-")) return "";
      const { PDFParse } = await import("pdf-parse");
      const parser = new PDFParse({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: false });
      try {
        const result = await parser.getText({ first: 24 });
        text = result.pages.map(page => page.text).join("\n");
      } finally { await parser.destroy(); }
    } else if (kind === "docx" || kind === "pptx" || kind === "xlsx") {
      if (bytes[0] !== 80 || bytes[1] !== 75) return "";
      const { default: AdmZip } = await import("adm-zip");
      const entries = new AdmZip(bytes).getEntries();
      let expanded = 0;
      if (entries.length > 700 || entries.some(({ entryName, header }) => {
        expanded += header.size;
        return expanded > 18 * 1024 * 1024 || header.size > FILE_LIMIT ||
          (header.flags & 1) || (header.size > 200_000 && header.size > 200 * header.compressedSize) ||
          /(^|\/)(?:vbaProject\.bin|embeddings\/|activeX\/|\.\.\/)/i.test(entryName);
      })) return "";
      const { readDocument } = await import("../document-structure/index.ts");
      text = readDocument(kind, bytes).markdown;
    } else {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }
    text = text.slice(0, TEXT_LIMIT);
    if (!safeDocument(name, kind, text, bytes)) return "";
    return passages(text.replace(/!\[[^\]]*]\([^)]*\)/g, " "), hint);
  } catch {
    // An unreadable, encrypted or scanned file cannot establish a fact.
    return "";
  }
}
