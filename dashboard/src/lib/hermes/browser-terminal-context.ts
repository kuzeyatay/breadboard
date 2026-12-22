import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { open, rm, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemPromptText } from "../system-prompts/service.ts";
import { type BrowserTerminalAccess, parseBrowserTerminalAccess } from "../browser-terminal.ts";

export interface BrowserTerminalPage {
  source?: "voice";
  surface?: "page" | "app";
  app?: Pick<BrowserTerminalPage, "url" | "title" | "text" | "selection" | "scrollY" | "viewportHeight" | "pageHeight">;
  url: string;
  title: string;
  capturedAt: string;
  text: string;
  links?: Array<{ text: string; url: string; downloadUrl?: string }>;
  selection: string;
  scrollY: number;
  viewportHeight: number;
  pageHeight: number;
  screenshot?: { dataUrl: string; width: number; height: number };
}

type Binding = { access: BrowserTerminalAccess; expires: number };
const shared = globalThis as typeof globalThis & { __browserTerminalBindings?: Map<number, Binding> };
const bindings = shared.__browserTerminalBindings ??= new Map<number, Binding>();

export function setBrowserTerminalContext(sessionId: number, access?: BrowserTerminalAccess): void {
  for (const [id, value] of bindings) if (value.expires < Date.now()) bindings.delete(id);
  if (!access) bindings.delete(sessionId);
  else bindings.set(sessionId, { access, expires: Date.now() + 30 * 60_000 });
}

export function getBrowserTerminalContext(sessionId: number): BrowserTerminalAccess | undefined {
  const binding = bindings.get(sessionId);
  if (!binding || binding.expires < Date.now()) { bindings.delete(sessionId); return undefined; }
  return binding.access;
}

export async function readBrowserTerminal(
  access: BrowserTerminalAccess,
  action: "read" | "screenshot" | "scroll" = "read",
  direction?: "up" | "down" | "top" | "bottom",
  surface?: "page" | "app",
): Promise<BrowserTerminalPage> {
  if (!parseBrowserTerminalAccess(access)) throw new Error("Invalid browser connection.");
  const response = await fetch(`http://127.0.0.1:${access.port}/browser-terminal`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${access.token}` },
    body: JSON.stringify({ action, direction, surface }), redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "The browser is unavailable.");
  return result as BrowserTerminalPage;
}

const RECEIPT_BYTES = 40;

async function receiveBrowserSource(
  access: BrowserTerminalAccess, url: string, output: FileHandle,
  limitForName: (name: string) => number, signal: AbortSignal, onProgress: () => void,
) {
  const response = await fetch(`http://127.0.0.1:${access.port}/browser-terminal`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${access.token}` },
    body: JSON.stringify({ action: "download", url }), redirect: "error", signal, cache: "no-store",
  }).catch(() => {
    throw new Error("The browser download was interrupted or the linked tab is unavailable. Check the source tab before retrying.");
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new Error(result.error || "The browser file could not be downloaded.");
  }
  let name: string;
  try { name = decodeURIComponent(response.headers.get("x-breadboard-filename") ?? "source"); }
  catch { throw new Error("The browser returned an invalid filename."); }
  name = name.replaceAll("\\", "/").split("/").pop()!.replace(/[^\p{L}\p{N} ._-]/gu, "_").slice(0, 180) || "source";
  const maxBytes = limitForName(name);
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The browser returned no file.");
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read().catch(() => {
        throw new Error("The browser download was interrupted. Check the linked page before retrying.");
      });
      if (done) break;
      onProgress();
      size += value.byteLength;
      if (size > maxBytes + RECEIPT_BYTES) throw new Error("The file exceeds the Garden upload limit.");
      await output.writeFile(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return { name, transferId: response.headers.get("x-breadboard-transfer-id") ?? "" };
}

/** The file stays on disk only until ingestion finishes, even on failure or a duplicate. */
export async function withBrowserTerminalSource<T>(
  access: BrowserTerminalAccess, url: string, limitForName: (name: string) => number,
  consume: (file: File) => Promise<T>,
): Promise<T> {
  if (!parseBrowserTerminalAccess(access)) throw new Error("Invalid browser connection.");
  const path = join(tmpdir(), `breadboard-browser-${randomUUID()}`);
  const output = await open(path, "wx", 0o600);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 95_000);
    let download;
    try {
      download = await receiveBrowserSource(access, url, output, limitForName, controller.signal, () => timer.refresh());
    } finally {
      clearTimeout(timer);
      controller.abort();
      await output.close();
    }
    const received = await openAsBlob(path);
    const size = received.size - RECEIPT_BYTES;
    const receipt = Buffer.from(await received.slice(-RECEIPT_BYTES).arrayBuffer());
    if (size <= 0 || !/^[a-f0-9]{32}$/.test(download.transferId) ||
        receipt.subarray(0, 32).toString("ascii") !== download.transferId ||
        receipt.readBigUInt64BE(32) !== BigInt(size)) {
      throw new Error("The browser download was interrupted before completion. Retry from the source tab.");
    }
    const bytes = received.slice(0, size);
    const header = Buffer.from(await bytes.slice(0, 1024).arrayBuffer());
    if (/^\s*(?:<!doctype\s+html|<html|<head|<body)/i.test(header.toString())) {
      throw new Error("The link returned a login or preview page instead of a file. Use its download link.");
    }
    let { name } = download;
    const pdf = header.subarray(0, 5).toString() === "%PDF-";
    if (/\.pdf$/i.test(name) && !pdf) throw new Error("The downloaded file is not a PDF. Check the download link and your sign-in.");
    if (pdf && !/\.pdf$/i.test(name)) name += ".pdf";
    return await consume(new File([bytes], name, { type: pdf ? "application/pdf" : "application/octet-stream" }));
  } finally {
    await rm(path, { force: true });
  }
}

export async function browserTerminalPrompt(
  access?: BrowserTerminalAccess,
  toolsAvailable = true,
  options: { onDemand?: boolean; userId?: number | null } = {},
): Promise<string> {
  if (!access) return "";
  if (options.onDemand && toolsAvailable) {
    // A linked view is a capability, not the topic of every spoken turn.
    // Avoid both the bridge round trip and unsolicited screen descriptions.
    return [
      systemPromptText("browser-context-1", options.userId),
      systemPromptText("browser-context-2", options.userId),
      systemPromptText("browser-context-3", options.userId),
      systemPromptText("browser-context-4", options.userId),
    ].join("\n\n");
  }
  try {
    const page = await readBrowserTerminal(access);
    return [
      page.source === "voice"
        ? systemPromptText("browser-context-5", options.userId)
        : systemPromptText("browser-context-6", options.userId),
      toolsAvailable
        ? page.source === "voice"
          ? systemPromptText("browser-context-7", options.userId)
          : systemPromptText("browser-context-8", options.userId)
        : systemPromptText("browser-context-9", options.userId),
      ...(toolsAvailable ? [systemPromptText("browser-context-10", options.userId)] : []),
      ...(toolsAvailable ? [systemPromptText("browser-context-11", options.userId)] : []),
      systemPromptText("browser-context-12", options.userId),
      JSON.stringify({ url: page.url, title: page.title, capturedAt: page.capturedAt, text: page.text, links: page.links, selection: page.selection,
        ...(page.source === "voice" ? { surface: page.surface, app: page.app } : {}) }),
    ].join("\n\n");
  } catch {
    return systemPromptText("browser-context-13", options.userId);
  }
}
