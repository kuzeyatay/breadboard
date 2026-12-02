import type { WebContents } from "electron";
import { extname } from "node:path";

// Keep this entry point in English so the upload controls have stable accessible
// names. The file is handed to Google's own input, never to a Breadboard server.
export const GOOGLE_AI_MODE_URL = "https://www.google.com/search?udm=50&hl=en";
export const GOOGLE_ATTACHMENT_EXTENSIONS = ["pdf", "png", "jpg", "jpeg", "webp", "avif", "heic", "heif", "bmp", "tif", "tiff"];

export function isGoogleAiModeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === "https://www.google.com" && !url.username && !url.password &&
      (url.pathname === "/aimode" || (url.pathname === "/search" && url.searchParams.get("udm") === "50"));
  } catch { return false; }
}

function waitingForGoogleSignIn(value: string): boolean {
  try {
    const url = new URL(value);
    return !url.username && !url.password &&
      ["https://accounts.google.com", "https://consent.google.com"].includes(url.origin);
  } catch { return false; }
}

// Runs in the Google document. Return a DOM node to CDP rather than exposing the
// chosen path or file bytes to page scripts before the origin check below.
function findGoogleFileInput(extension: string, menuOpened: boolean) {
  if (location.origin !== "https://www.google.com" ||
      !(location.pathname === "/aimode" || (location.pathname === "/search" && new URLSearchParams(location.search).get("udm") === "50"))) return "left";
  const visible = (element: Element) => element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== "hidden" && !element.closest("[inert]");
  const buttons = Array.from(document.querySelectorAll<HTMLElement>("button, [role=button]")).filter(visible);
  if (buttons.some(button => /^(Accept all|Reject all)$/i.test(button.textContent?.trim() ?? ""))) return "attention";
  const composer = Array.from(document.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="Ask anything"]')).find(visible);
  if (!composer || composer.disabled) return "waiting";
  const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]')).filter(input => !input.disabled);
  const compatible = inputs.filter(input => {
    const accept = input.accept.toLowerCase();
    if (!accept || accept === "*/*") return true;
    if (extension === "pdf") return accept.includes("application/pdf") || accept.split(",").some(part => part.trim() === ".pdf");
    return accept.includes("image/") || accept.split(",").some(part => part.trim() === `.${extension}`);
  });
  // Prefer the document input over the separate image/Lens picker for PDFs.
  const input = compatible.find(input => extension === "pdf" ? /pdf/.test(input.accept) : /image\//.test(input.accept)) ?? compatible[0];
  if (input) return input;
  if (!menuOpened) {
    const add = buttons.find(button => /^Add files(?:,| and|$)/i.test(button.getAttribute("aria-label") ?? ""));
    if (add && add.getAttribute("aria-disabled") !== "true" && !(add as HTMLButtonElement).disabled) {
      add.click();
      return "opened";
    }
  }
  return "waiting";
}

function fillGoogleQuestion(query: string) {
  if (location.origin !== "https://www.google.com" ||
      !(location.pathname === "/aimode" || (location.pathname === "/search" && new URLSearchParams(location.search).get("udm") === "50"))) return;
  const input = Array.from(document.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="Ask anything"]'))
    .find(element => element.getClientRects().length > 0 && !element.disabled);
  if (!input || input.value.trim()) return;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, query);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
}

/** Attach a user-picked file to the native Google page; leave Send to the user. */
export async function attachGoogleSearchDocument(contents: WebContents, filePath: string, query = "", timeoutMs = 90_000): Promise<void> {
  const extension = extname(filePath).slice(1).toLowerCase();
  if (!GOOGLE_ATTACHMENT_EXTENSIONS.includes(extension)) throw new Error("Choose a PDF or image for Google Search.");
  const debug = contents.debugger;
  const ownsDebugger = !debug.isAttached();
  if (ownsDebugger) debug.attach("1.3");
  let detached = false;
  const onDetach = () => { detached = true; };
  debug.on("detach", onDetach);
  let menuOpened = false;
  const onNavigate = () => { menuOpened = false; };
  contents.on("did-navigate", onNavigate);
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      if (contents.isDestroyed() || detached) throw new Error("The Google attachment tab was closed. Try again from Terminal.");
      const url = contents.getURL();
      if (!isGoogleAiModeUrl(url)) {
        if (url && url !== "about:blank" && !waitingForGoogleSignIn(url)) throw new Error("The Google tab navigated away before the file was attached.");
      } else {
        let result;
        try {
          result = await debug.sendCommand("Runtime.evaluate", {
            expression: `(${findGoogleFileInput.toString()})(${JSON.stringify(extension)}, ${menuOpened})`,
            userGesture: true,
          });
        } catch {
          // A sign-in redirect or a document replacement can destroy the current
          // execution context. Recheck the new origin before trying again.
          if (contents.isDestroyed() || detached) throw new Error("The Google attachment tab was closed. Try again from Terminal.");
        }
        if (result?.result?.value === "opened") menuOpened = true;
        const object = result?.result;
        if (object?.subtype === "node" && object.objectId) {
          try {
            if (!isGoogleAiModeUrl(contents.getURL())) throw new Error("The Google tab navigated away before the file was attached.");
            await debug.sendCommand("DOM.setFileInputFiles", { objectId: object.objectId, files: [filePath] });
            // Prefill the user's question, without submitting it or replacing
            // anything they have typed in Google while its upload was preparing.
            if (query.trim() && isGoogleAiModeUrl(contents.getURL())) await debug.sendCommand("Runtime.evaluate", {
              expression: `(${fillGoogleQuestion.toString()})(${JSON.stringify(query.slice(0, 8192))})`,
            }).catch(() => undefined);
            return;
          } finally {
            await debug.sendCommand("Runtime.releaseObject", { objectId: object.objectId }).catch(() => undefined);
          }
        }
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error("Google’s attachment controls aren’t ready. Finish any Google sign-in or consent step, then return to Terminal and try again.");
  } finally {
    contents.removeListener("did-navigate", onNavigate);
    debug.removeListener("detach", onDetach);
    if (ownsDebugger && !detached && debug.isAttached()) debug.detach();
  }
}
