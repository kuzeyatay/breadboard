/**
 * Microsoft suppresses FIDO/Windows Hello sign-in for Electron user agents,
 * although Chromium already supports the native Windows WebAuthn API. Present
 * the actual Chromium identity for web browsing, retaining its OS and major
 * version. Like Chrome's reduced user agent, the version reads "<major>.0.0.0":
 * Cloudflare hard-blocks (Elsevier's CPE00001) a Chrome token carrying a full
 * build number, which only non-Chrome Chromium shells still send.
 * This belongs only to browser profiles; the product session keeps its identity.
 */
export function browserUserAgent(userAgent: string): string {
  if (!/\bChrome\/\d/.test(userAgent)) return userAgent;
  return userAgent.replace(/\s+(?:Electron|Breadboard(?:-desktop)?)\/\S+/gi, "").replace(/\bChrome\/(\d+)(?:\.\d+)+/, "Chrome/$1.0.0.0");
}

/**
 * Google refuses sign-in ("This browser or app may not be secure") from a
 * browser that claims to be plain Chrome and is not, and accepts one that names
 * itself. Its sign-in host therefore gets Breadboard's own product token.
 */
export function googleSignInUserAgent(userAgent: string, version: string): string {
  if (!/\bChrome\/\d/.test(userAgent) || /\sBreadboard\/\S/.test(userAgent)) return userAgent;
  const product = ` Breadboard/${version.replace(/[^\w.-]/g, "") || "0"}`;
  return / Safari\/\S+$/.test(userAgent) ? userAgent.replace(/ Safari\/\S+$/, match => product + match) : userAgent + product;
}

/**
 * Google's hosts keep Electron's own client hints (no headers, no "Google
 * Chrome" brand): its sign-in accepts the browser only while it does not pass
 * for Chrome.
 * Keep in sync with installChromeBrand in preload/browser-preload.ts.
 */
export const KEEPS_CHROMIUM_HINTS = /(^|\.)(google(\.[a-z]{2,3}){1,2}|youtube\.com|gstatic\.com|googleapis\.com|googleusercontent\.com)$/i;

type Brand = { brand: string; version: string };
const GREASE_CHARS = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
const BRAND_ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

/**
 * The brand list Google Chrome reports for a version, following Chromium's
 * GenerateBrandVersionList: the GREASE brand, its version and the order all
 * derive from the major version (Chrome 131 sends "Google Chrome", "Chromium",
 * "Not_A Brand";v="24"). Mirrored in preload/browser-preload.ts installChromeBrand.
 */
export function chromeBrands(version: string, full: boolean): Brand[] {
  const major = Number.parseInt(version, 10);
  const own = full ? version : String(major);
  const grease = { brand: `Not${GREASE_CHARS[major % 11]}A${GREASE_CHARS[(major + 1) % 11]}Brand`, version: ["8", "99", "24"][major % 3]! + (full ? ".0.0.0" : "") };
  const order = BRAND_ORDERS[major % 6]!;
  const brands: Brand[] = [];
  brands[order[0]!] = grease;
  brands[order[1]!] = { brand: "Chromium", version: own };
  brands[order[2]!] = { brand: "Google Chrome", version: own };
  return brands;
}

const brandHeader = (brands: Brand[]) => brands.map(({ brand, version }) => `"${brand}";v="${version}"`).join(", ");

/**
 * Electron sends no Sec-CH-UA headers, which real Chrome sends on every secure
 * request; bot screens (Elsevier's CPE00001) block "Chrome" without them. The
 * hints real Chrome would send for this user agent, or null when it is not one.
 */
export function chromeClientHints(userAgent: string): Record<string, string> | null {
  const version = /\bChrome\/(\d+\.[\d.]+)/.exec(userAgent)?.[1];
  if (!version || /\bAndroid\b|\bMobile\b/.test(userAgent)) return null;
  const platform = /Windows/.test(userAgent) ? "Windows" : /Mac OS X/.test(userAgent) ? "macOS" : /CrOS/.test(userAgent) ? "Chrome OS" : /Linux/.test(userAgent) ? "Linux" : "Unknown";
  return { "sec-ch-ua": brandHeader(chromeBrands(version, false)), "sec-ch-ua-mobile": "?0", "sec-ch-ua-platform": `"${platform}"` };
}

interface HeaderSession {
  webRequest: {
    onBeforeSendHeaders(filter: { urls: string[] },
      listener: (details: { url: string; requestHeaders: Record<string, string> },
        callback: (response: { requestHeaders: Record<string, string> }) => void) => void): void;
  };
}
const identifiedSessions = new WeakSet<object>();

/**
 * Electron keeps one onBeforeSendHeaders listener per session, so the browser
 * profile's whole request identity lives here: Breadboard's name on Google's
 * sign-in host, Chrome's client hints on secure requests everywhere outside Google.
 * `chromeVersion` is the full Chromium version the reduced user agent hides; the
 * sign-in host keeps seeing it, exactly as before the reduction.
 */
export function identifyBrowser(browserSession: HeaderSession, version: string, chromeVersion = process.versions.chrome ?? ""): void {
  if (identifiedSessions.has(browserSession)) return;
  identifiedSessions.add(browserSession);
  browserSession.webRequest.onBeforeSendHeaders({ urls: ["*://*/*"] }, (details, callback) => {
    let url: URL | null = null;
    try { url = new URL(details.url); } catch { /* keep headers */ }
    const requestHeaders = { ...details.requestHeaders };
    const userAgentName = Object.keys(requestHeaders).find(name => name.toLowerCase() === "user-agent");
    const userAgent = userAgentName ? requestHeaders[userAgentName]! : "";
    const major = /\bChrome\/(\d+)\./.exec(userAgent)?.[1];
    const fullVersion = major && chromeVersion.startsWith(`${major}.`) ? chromeVersion : `${major}.0.0.0`;
    if (url?.hostname === "accounts.google.com") {
      if (userAgentName) requestHeaders[userAgentName] = googleSignInUserAgent(userAgent.replace(/\bChrome\/\d+\.0\.0\.0\b/, `Chrome/${fullVersion}`), version);
    } else if (url?.protocol === "https:" && !KEEPS_CHROMIUM_HINTS.test(url.hostname)) {
      const hints = chromeClientHints(userAgent);
      if (hints) {
        for (const name of Object.keys(requestHeaders)) {
          const key = name.toLowerCase();
          if (key === "sec-ch-ua-full-version-list") requestHeaders[name] = brandHeader(chromeBrands(fullVersion, true));
          else if (key in hints) delete requestHeaders[name];
        }
        Object.assign(requestHeaders, hints);
      }
    }
    callback({ requestHeaders });
  });
}
