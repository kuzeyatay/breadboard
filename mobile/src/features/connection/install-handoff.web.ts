// WebKit 17.2+ copies cookies when installing a Home Screen app. Only a
// marker is visible to normal requests. The two-minute, unused QR is scoped
// to a path we NEVER request. The service worker reads it locally using
// CookieStore and answers the installing window over a private MessagePort.
const pending = "__Host-bb-install";
const attributes = "; Path=/; SameSite=Strict; Secure";
const once = "__Secure-bb-once=";
// A path under the worker script also works on engines that enforce the
// script URL itself as the cookie API's scope prefix.
const local = "; Path=/sw.js/.breadboard-install-once; SameSite=Strict; Secure";
const code = /^[0-9a-f]{64}$/;

export function stageInstall(secret: string) {
  if (!code.test(secret) || !window.isSecureContext || !("cookieStore" in window)) return;
  try {
    document.cookie = once + secret + local + "; Max-Age=120";
    document.cookie = pending + "=1" + attributes + "; Max-Age=120";
  } catch { /* Use the scanner if cookies are disabled. */ }
}

export async function takeInstall(): Promise<string | null> {
  if (!window.isSecureContext || location.pathname !== "/" || location.search || location.hash ||
      !("serviceWorker" in navigator) || !("cookieStore" in window)) return null;
  try {
    if (!document.cookie.split(/;\s*/).includes(pending + "=1")) return null;
    document.cookie = pending + "=" + attributes + "; Max-Age=0";
    return await new Promise<string|null>(resolve => {
      const pipe = new MessageChannel();
      const timeout = setTimeout(() => finish(null), 12000);
      let done = false;
      function finish(result: string|null) {
        done = true;
        clearTimeout(timeout);
        pipe.port1.close();
        try { document.cookie = once + local + "; Max-Age=0"; } catch { /* Expires independently. */ }
        resolve(result);
      }
      pipe.port1.onmessage = ({data}) => finish(typeof data === "string" && code.test(data)
        ? location.origin + "/#link=" + data : null);
      void navigator.serviceWorker.ready.then(registration => {
        if (done) return;
        if (!registration.active) return finish(null);
        registration.active.postMessage({type:"claim-install"}, [pipe.port2]);
      }).catch(() => finish(null));
    });
  } catch { return null; }
}
