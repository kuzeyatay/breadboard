/**
 * Microsoft suppresses FIDO/Windows Hello sign-in for Electron user agents,
 * although Chromium already supports the native Windows WebAuthn API. Present
 * the actual Chromium identity for web browsing, retaining its version and OS.
 * This belongs only to browser profiles; the product session keeps its identity.
 */
export function browserUserAgent(userAgent: string): string {
  if (!/\bChrome\/\d/.test(userAgent)) return userAgent;
  return userAgent.replace(/\s+(?:Electron|Breadboard(?:-desktop)?)\/\S+/gi, "");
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

interface HeaderSession {
  webRequest: {
    onBeforeSendHeaders(filter: { urls: string[] },
      listener: (details: { requestHeaders: Record<string, string> },
        callback: (response: { requestHeaders: Record<string, string> }) => void) => void): void;
  };
}
const identifiedSessions = new WeakSet<object>();

/** Name Breadboard on every request a browser profile sends to Google's sign-in host. */
export function identifyToGoogleSignIn(browserSession: HeaderSession, version: string): void {
  if (identifiedSessions.has(browserSession)) return;
  identifiedSessions.add(browserSession);
  browserSession.webRequest.onBeforeSendHeaders({ urls: ["https://accounts.google.com/*"] }, (details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    for (const name of Object.keys(requestHeaders)) {
      if (name.toLowerCase() === "user-agent") requestHeaders[name] = googleSignInUserAgent(requestHeaders[name]!, version);
    }
    callback({ requestHeaders });
  });
}
