import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { WebContents } from "electron";

// Keep in step with the Terminal file picker (dashboard/src/lib/local-document.ts).
const VIEWABLE = /\.(?:md|markdown|txt|pdf|docx|xlsx|pptx|odt|ods|odp|png|jpe?g|gif|webp|avif|bmp|mp4|mov|m4v|webm)$/i;

export function addressFilePath(input: string): string | null {
  let value = input.trim();
  if ((value.startsWith('"') || value.startsWith("'")) && value.endsWith(value[0]!)) {
    value = value.slice(1, -1);
  }
  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value);
      if (url.hostname || url.search || url.hash) return null;
      value = fileURLToPath(url, { windows: true });
    } catch { return null; }
  }
  // Only fully qualified drive paths. Exclude network shares, device paths,
  // alternate data streams and control characters, even in encoded file URLs.
  if (!/^[a-z]:[\\/]/i.test(value) || /[<>:"|?*\x00-\x1f]/.test(value.slice(2))) return null;
  return path.win32.normalize(value);
}

export async function addressDestination(input: string) {
  const requested = addressFilePath(input);
  if (!requested) return null;
  try {
    const file = await realpath(requested);
    if (!addressFilePath(file)) return null;
    const info = await stat(file);
    if (info.isDirectory()) return { kind: "folder", file } as const;
    if (!info.isFile()) return null;
    return { kind: VIEWABLE.test(file) ? "document" : "reveal", file } as const;
  } catch { return null; }
}

// The freshly opened viewer signals when its own input has hydrated. Give it
// the same native File as a picker selection, without putting a path in the
// URL, sending bytes over IPC, or exposing a general file read API.
export async function selectAddressDocument(contents: WebContents, viewer: string, file: string): Promise<boolean> {
  const debug = contents.debugger;
  const ownsDebugger = !debug.isAttached();
  let objectId: string | undefined;
  try {
    if (contents.getURL() !== viewer) return false;
    if (ownsDebugger) debug.attach("1.3");
    const { result } = await debug.sendCommand("Runtime.evaluate", {
      expression: 'document.querySelector("input[type=file][data-local-document-picker]")',
    });
    objectId = result?.objectId;
    if (!objectId || result.subtype !== "node" || contents.isDestroyed() || contents.getURL() !== viewer) return false;
    await debug.sendCommand("DOM.setFileInputFiles", { objectId, files: [file] });
    return true;
  } catch { return false; }
  finally {
    if (!contents.isDestroyed() && debug.isAttached()) {
      if (objectId) await debug.sendCommand("Runtime.releaseObject", { objectId }).catch(() => undefined);
      if (ownsDebugger && !contents.isDestroyed() && debug.isAttached()) debug.detach();
    }
  }
}
