import type { WebContents } from "electron";

const REFUSAL_PATH = /^\/(?:v3\/)?signin\/rejected\/?$/;

/**
 * Google signs people in inside Breadboard's own tabs: that is the only place a
 * sign-in can give those tabs a session. Sending it to the system browser left
 * Breadboard signed out while Chrome, already signed in, just opened the site.
 * Only Google's own "this browser may not be secure" refusal is handed off.
 */
export function isGoogleSignInRefusal(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === "https://accounts.google.com" && !parsed.username && !parsed.password
      && REFUSAL_PATH.test(parsed.pathname);
  } catch { return false; }
}

function safeSite(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const site = new URL(value);
    return site.protocol === "https:" && !site.username && !site.password && site.hostname !== "accounts.google.com"
      ? site.href : null;
  } catch { return null; }
}

/** Where the system browser should start after a refusal: the site the person
 * was signing in to, so it can begin its own sign-in there. */
export function googleSignInDestination(url: string, currentPage?: string): string | null {
  if (!isGoogleSignInRefusal(url)) return null;
  return safeSite(new URL(url).searchParams.get("continue")) ?? safeSite(currentPage) ?? "https://accounts.google.com/";
}

/** Leave Google's refusal page for the system browser. A refusal Google shows
 * without a cancellable navigation is still handed off, once per page. */
export function attachGoogleSignInHandoff(contents: WebContents, open: (url: string) => void,
  currentPage: () => string = () => contents.getURL(), enabled: () => boolean = () => true): void {
  const handoff = (event: Electron.Event | null, url: string) => {
    if (event?.defaultPrevented || contents.isDestroyed() || !enabled()) return;
    const target = googleSignInDestination(url, currentPage());
    if (!target) return;
    event?.preventDefault();
    open(target);
  };
  contents.on("will-navigate", handoff);
  contents.on("will-redirect", (event, url, _inPlace, mainFrame) => {
    if (mainFrame) handoff(event, url);
  });
  contents.on("did-navigate-in-page", (_event, url, mainFrame) => {
    if (mainFrame) handoff(null, url);
  });
}
