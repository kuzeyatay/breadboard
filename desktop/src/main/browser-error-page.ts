import type { BreadboardWindowTheme } from "./window-options";

/**
 * The page Breadboard's browser shows when a website cannot be shown.
 *
 * Chromium commits an empty error document for a failed navigation and leaves
 * drawing it to the embedder. The page is written into that document rather
 * than navigated to, so the address bar, history, Back and Reload all keep
 * pointing at the address that failed.
 */

export interface BrowserErrorCopy {
  /** Tab title; the site's name, as a loaded page would show. */
  tab: string;
  heading: string;
  /** One sentence. `host` is emphasised wherever it appears. */
  message: string;
  host: string;
  suggestions: string[];
  /** The technical name, e.g. ERR_CONNECTION_REFUSED or HTTP ERROR 404. */
  code: string;
  /** Reload by itself once the computer is back online. */
  retryWhenOnline?: boolean;
}

export const BROWSER_CRASH_PAGE_PREFIX = `data:text/html;charset=utf-8,${encodeURIComponent("<!--bb-page-crashed-->")}`;

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

function hostOf(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") return decodeURIComponent(parsed.pathname.split("/").pop() || "This file");
    return parsed.host || url;
  } catch {
    return url || "This site";
  }
}

const CHECK_CONNECTION = "Check your internet connection";
const CHECK_ADDRESS = "Check the address for typing mistakes";
const CHECK_VPN = "Check your VPN, proxy and firewall settings";
const TRY_LATER = "Try again in a few minutes";

/** Chromium net error (negative `errorCode` from did-fail-load) to plain words. */
export function browserLoadErrorCopy(errorCode: number, description: string, url: string): BrowserErrorCopy {
  const host = hostOf(url);
  const code = /^ERR_[A-Z0-9_]+$/.test(description) ? description : `ERR_FAILED (${errorCode})`;
  const page = (heading: string, message: string, suggestions: string[], extra: Partial<BrowserErrorCopy> = {}): BrowserErrorCopy =>
    ({ tab: host, heading, message, host, suggestions, code, ...extra });
  const unreachable = (message: string, suggestions = [CHECK_CONNECTION, CHECK_VPN]) =>
    page("This site can’t be reached", message, suggestions);

  switch (errorCode) {
    case -106: // INTERNET_DISCONNECTED
      return page("No internet", "Your computer is offline.",
        ["Check your network cable, modem and router", "Reconnect to Wi-Fi", "This page reloads by itself when you are back online"],
        { retryWhenOnline: true });
    case -105: // NAME_NOT_RESOLVED
    case -137: // NAME_RESOLUTION_FAILED
    case -803: // DNS_SERVER_FAILED
    case -806: // DNS_SEARCH_EMPTY
      return unreachable(`${host}’s server address could not be found.`, [CHECK_ADDRESS, CHECK_CONNECTION, CHECK_VPN]);
    case -102: // CONNECTION_REFUSED
    case -27: // BLOCKED_BY_RESPONSE (a site that will not be shown inside another)
      return unreachable(`${host} refused to connect.`);
    case -7: // TIMED_OUT
    case -118: // CONNECTION_TIMED_OUT
      return unreachable(`${host} took too long to respond.`);
    case -101: // CONNECTION_RESET
      return unreachable("The connection was reset.");
    case -100: // CONNECTION_CLOSED
    case -324: // EMPTY_RESPONSE
      return page("This page isn’t working", `${host} didn’t send any data.`, [TRY_LATER]);
    case -109: // ADDRESS_UNREACHABLE
    case -108: // ADDRESS_INVALID
      return unreachable(`${host} is unreachable.`);
    case -21: // NETWORK_CHANGED
      return page("Your connection was interrupted", "A network change was detected.", ["Reload the page"]);
    case -310: // TOO_MANY_REDIRECTS
      return page("This page isn’t working", `${host} redirected you too many times.`, ["Clear this site’s cookies, then reload"]);
    case -20: // BLOCKED_BY_CLIENT
      return page("This page was blocked", `${host} was blocked by Breadboard’s ad blocker or an extension.`,
        ["Turn off the ad blocker or the extension for this site, then reload"]);
    case -22: // BLOCKED_BY_ADMINISTRATOR
    case -10: // ACCESS_DENIED
      return page("Access was denied", `You don’t have permission to open ${host}.`, []);
    case -6: // FILE_NOT_FOUND
      return page("This file can’t be found", `${host} may have been moved, renamed or deleted.`, []);
    case -300: // INVALID_URL
    case -301: // DISALLOWED_URL_SCHEME
    case -302: // UNKNOWN_URL_SCHEME
    case -312: // UNSAFE_PORT
      return unreachable(`The address for ${host} is not one Breadboard can open.`, [CHECK_ADDRESS]);
    case -111: // TUNNEL_CONNECTION_FAILED
    case -115: // PROXY_AUTH_UNSUPPORTED
    case -130: // PROXY_CONNECTION_FAILED
    case -336: // PROXY_CERTIFICATE_INVALID
      return page("No internet", "Something is wrong with the proxy or VPN this connection goes through.", [CHECK_VPN, CHECK_CONNECTION]);
    case -400: // CACHE_MISS
      return page("This page needs to be loaded again", `${host} has to be asked for this page again. Reloading repeats anything you just sent, such as a form.`, []);
    case -330: // CONTENT_DECODING_FAILED
    case -320: // INVALID_RESPONSE
    case -379: // HTTP_RESPONSE_CODE_FAILURE
    case -355: // INCOMPLETE_CHUNKED_ENCODING
    case -354: // CONTENT_LENGTH_MISMATCH
    case -337: // HTTP2_PROTOCOL_ERROR
    case -356: // QUIC_PROTOCOL_ERROR
      return page("This page isn’t working", `${host} sent a response Breadboard could not read.`, [TRY_LATER]);
  }
  // Certificate problems: -200 to -219.
  if (errorCode <= -200 && errorCode > -220) {
    const why = errorCode === -201 ? "Its security certificate has expired or is not valid yet."
      : errorCode === -200 ? "Its security certificate belongs to a different site."
      : errorCode === -206 ? "Its security certificate has been revoked."
      : "Its security certificate is not trusted.";
    return page("Your connection is not private",
      `Breadboard could not confirm that this really is ${host}. ${why} Someone may be trying to read what you send to it.`,
      errorCode === -201 ? ["Check that your computer’s date and time are right", "Don’t enter passwords or card numbers on this site"]
        : ["Don’t enter passwords or card numbers on this site", "Try again on another network"]);
  }
  // TLS handshake problems.
  if ([-107, -110, -112, -113, -114, -116, -117, -123, -124, -125, -126, -129, -134, -135, -141, -148, -150, -153, -156, -164, -501].includes(errorCode)) {
    return page("This site can’t provide a secure connection", `${host} sent a response Breadboard could not trust.`, [TRY_LATER, CHECK_VPN]);
  }
  return unreachable(`${host} could not be loaded.`, [CHECK_CONNECTION, CHECK_VPN, TRY_LATER]);
}

/** A page whose server answered with an error status and nothing to show. */
export function browserHttpErrorCopy(status: number, url: string): BrowserErrorCopy {
  const host = hostOf(url);
  const page = (heading: string, message: string, suggestions: string[] = []): BrowserErrorCopy =>
    ({ tab: host, heading, message, host, suggestions, code: `HTTP ERROR ${status}` });
  switch (status) {
    case 400: return page("This page isn’t working", `${host} could not understand the request.`, ["Clear this site’s cookies, then reload"]);
    case 401: return page("Sign-in needed", `${host} needs you to sign in before it shows this page.`);
    case 403: return page("Access was denied", `You don’t have permission to see this page on ${host}.`);
    case 404: return page("This page can’t be found", `${host} has no page at this address.`, [CHECK_ADDRESS]);
    case 408: return page("This page isn’t working", `${host} took too long to respond.`, [TRY_LATER]);
    case 410: return page("This page is gone", `${host} has removed this page.`);
    case 429: return page("Too many requests", `${host} is asking you to slow down.`, [TRY_LATER]);
    case 451: return page("This page is unavailable", `${host} can’t show this page for legal reasons.`);
  }
  if (status >= 500) return page("This page isn’t working", `${host} is currently unable to handle this request.`, [TRY_LATER]);
  return page("This page isn’t working", `${host} answered with an error and nothing to show.`, [TRY_LATER]);
}

export function browserCrashCopy(url: string): BrowserErrorCopy {
  const host = hostOf(url);
  return {
    tab: host, host, heading: "This page keeps crashing",
    message: `Something on ${host} made the page stop working more than once.`,
    suggestions: ["Reload the page", "Close other tabs or apps to free up memory"], code: "PAGE_CRASHED",
  };
}

export function dashboardHttpErrorCopy(status: number): BrowserErrorCopy {
  const message = status === 503 ? "Breadboard’s local server is temporarily unavailable."
    : status === 502 ? "Breadboard’s local server received an invalid response from a service it needs."
    : status === 504 ? "A service Breadboard needs took too long to respond."
    : "Breadboard’s local server encountered an error while opening this page.";
  return {
    tab: "Breadboard", host: "", heading: "This page couldn’t open",
    message: message + " Reload to try again.", suggestions: [], code: `HTTP ERROR ${status}`,
  };
}

/** A slice of bread having a bad day. Colours come from the page's variables. */
export const SAD_BREAD_SVG = `<svg class="bb-bread" viewBox="0 0 72 72" width="72" height="72" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
<path class="bb-crust" d="M19 31.5C10.5 30 9 15.5 22.5 13 29 6.5 43 6.5 49.5 13 63 15.5 61.5 30 53 31.5V58a4.5 4.5 0 0 1-4.5 4.5h-25A4.5 4.5 0 0 1 19 58Z" stroke-width="3"/>
<path class="bb-face" d="M26 39.6l4.4-2.4M46 39.6l-4.4-2.4" stroke-width="2.2"/>
<circle class="bb-eye" cx="29.3" cy="43.6" r="1.9"/><circle class="bb-eye" cx="42.7" cy="43.6" r="1.9"/>
<path class="bb-face" d="M30 55q6-5.5 12 0" stroke-width="2.4"/>
<path class="bb-tear" d="M46.8 47.4c1.5 2 2.2 3.1 2.2 4.1a2.2 2.2 0 0 1-4.4 0c0-1 .7-2.1 2.2-4.1Z"/>
<path class="bb-crumb" d="M8 60.5h.1M12.5 65h.1M62.5 63h.1M66 58h.1" stroke-width="3"/>
</svg>`;

export const BROWSER_ERROR_PAGE_CSS = `
html.bb-error-page{--bb-bg:#ffffff;--bb-fg:#1d2520;--bb-muted:#65706a;--bb-line:#e3e2da;--bb-accent:#2f6b4f;--bb-on-accent:#ffffff;--bb-crust:#b9854a;--bb-crumb:#f6e3c0;--bb-face:#7a5530;--bb-tear:#6aa9d8;color-scheme:light;background:var(--bb-bg)}
html.bb-error-page[data-bb-theme=dark]{--bb-bg:#0f1210;--bb-fg:#e8ece8;--bb-muted:#9aa49d;--bb-line:#2d342f;--bb-accent:#7cc4a0;--bb-on-accent:#0f1210;--bb-crust:#c99a62;--bb-crumb:#4b3b27;--bb-face:#ecd2ab;--bb-tear:#7fb8e2;color-scheme:dark}
html.bb-error-page,html.bb-error-page body{margin:0;padding:0;min-height:100%}
html.bb-error-page body{background:var(--bb-bg);color:var(--bb-fg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.bb-error{box-sizing:border-box;width:min(600px,100%);margin:0 auto;padding:14vh 24px 48px}
.bb-error *{box-sizing:border-box}
.bb-bread{display:block;margin:0 0 28px -4px}
.bb-crust{stroke:var(--bb-crust);fill:var(--bb-crumb)}.bb-face{stroke:var(--bb-face)}.bb-eye{fill:var(--bb-face)}.bb-tear{fill:var(--bb-tear)}.bb-crumb{stroke:var(--bb-crust)}
.bb-error h1{font-size:24px;line-height:1.25;font-weight:600;margin:0 0 12px;letter-spacing:-.01em;color:var(--bb-fg)}
.bb-error p{margin:0;color:var(--bb-muted);overflow-wrap:anywhere}
.bb-error strong{color:var(--bb-fg);font-weight:600}
.bb-error .bb-try{margin-top:18px}
.bb-error ul{margin:6px 0 0;padding:0 0 0 22px;color:var(--bb-muted)}
.bb-error li{margin:2px 0}
.bb-error .bb-code{margin-top:20px;font-size:12px;letter-spacing:.02em;color:var(--bb-muted);font-family:ui-monospace,"Cascadia Mono",Consolas,monospace}
.bb-error .bb-actions{margin-top:32px;display:flex;gap:10px}
html.bb-dashboard-error body{min-height:100vh;display:grid;place-items:center}
.bb-dashboard-error .bb-error{padding:32px 24px;text-align:center}
.bb-dashboard-error .bb-bread{margin:0 auto 24px}
.bb-dashboard-error .bb-actions{justify-content:center}
.bb-error button{appearance:none;border:0;border-radius:10px;corner-shape:squircle;padding:9px 20px;background:var(--bb-accent);color:var(--bb-on-accent);font:inherit;font-weight:600;cursor:pointer}
.bb-error button:hover{filter:brightness(1.08)}
.bb-error button:focus-visible{outline:2px solid var(--bb-accent);outline-offset:2px}
html.bb-error-frame .bb-error{padding:24px 20px;width:100%}
html.bb-error-frame .bb-bread{width:48px;height:48px;margin-bottom:14px}
html.bb-error-frame .bb-error h1{font-size:15px;font-weight:500;margin:0;color:var(--bb-muted)}
`.trim();

function browserErrorBody(copy: BrowserErrorCopy, frame: boolean): string {
  const host = escapeHtml(copy.host);
  const emphasised = (text: string) => host ? escapeHtml(text).split(host).join(`<strong>${host}</strong>`) : escapeHtml(text);
  // Inside another page there is room for one line, as in other browsers.
  if (frame) return `<main class="bb-error">${SAD_BREAD_SVG}<h1>${emphasised(copy.message)}</h1></main>`;
  const suggestions = copy.suggestions.length
    ? `<p class="bb-try">Try:</p><ul>${copy.suggestions.map(item => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : "";
  return `<main class="bb-error">${SAD_BREAD_SVG}<h1>${escapeHtml(copy.heading)}</h1><p>${emphasised(copy.message)}</p>${suggestions}`
    + `<p class="bb-code">${escapeHtml(copy.code)}</p><div class="bb-actions"><button type="button" id="bb-error-reload">Reload</button></div></main>`;
}

export interface BrowserErrorScriptOptions {
  theme: BreadboardWindowTheme;
  /** A frame inside a page gets the one-line version. */
  frame?: boolean;
  /**
   * "error-document": only draw into Chromium's own empty error document, so a
   * page that loaded partly before its connection dropped is left alone.
   * "blank-document": only draw when the server's answer left nothing on screen.
   */
  only: "error-document" | "blank-document" | { dashboardErrorUrl: string };
}

/**
 * Script that draws the error page into the current document. It resolves to
 * true when it drew the page.
 */
export function browserErrorPageScript(copy: BrowserErrorCopy, options: BrowserErrorScriptOptions): string {
  const frame = options.frame === true;
  const data = JSON.stringify({
    head: `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(copy.tab)}</title><style>${BROWSER_ERROR_PAGE_CSS}</style>`,
    body: browserErrorBody(copy, frame), theme: options.theme, frame, only: options.only, online: copy.retryWhenOnline === true,
  }).replace(/</g, "\\u003c");
  return `(() => {
  const page = ${data};
  if (page.only === "error-document") {
    if (!location.href.startsWith("chrome-error://")) return false;
  } else if (page.only === "blank-document") {
    const body = document.body;
    if (body && (body.innerText || "").trim()) return false;
    if (document.querySelector("script,style,link[rel~=stylesheet],img,svg,canvas,video,audio,iframe,frame,object,embed,input,button")) return false;
  } else if (location.href !== page.only.dashboardErrorUrl) {
    return false;
  }
  const root = document.documentElement;
  if (!root || root.classList.contains("bb-error-page")) return false;
  root.innerHTML = "<head>" + page.head + "</head><body>" + page.body + "</body>";
  root.classList.add("bb-error-page");
  if (page.only.dashboardErrorUrl) root.classList.add("bb-dashboard-error");
  if (page.frame) root.classList.add("bb-error-frame");
  root.setAttribute("data-bb-theme", page.theme);
  root.setAttribute("lang", "en");
  const reload = () => location.reload();
  document.getElementById("bb-error-reload")?.addEventListener("click", reload);
  if (page.online) window.addEventListener("online", reload, { once: true });
  return true;
})()`;
}

/**
 * A stand-alone page for a tab whose renderer keeps dying: there is no
 * document left to draw into, so this one is loaded in its place. Its Reload
 * goes back to the entry that crashed, which loads it afresh.
 */
export function browserCrashPage(url: string, theme: BreadboardWindowTheme): string {
  const copy = browserCrashCopy(url);
  const target = JSON.stringify(url).replace(/</g, "\\u003c");
  const html = `<!--bb-page-crashed--><!doctype html><html lang="en" class="bb-error-page" data-bb-theme="${theme}"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(copy.tab)}</title><style>${BROWSER_ERROR_PAGE_CSS}</style></head>`
    + `<body>${browserErrorBody(copy, false)}<script>document.getElementById("bb-error-reload").addEventListener("click",()=>{if(history.length>1)history.back();else location.replace(${target});});</script></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
