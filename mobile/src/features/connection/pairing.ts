// Adapted from T3 Code Mobile's QR exchange. Require an exact origin, grant
// format and path. A QR can never point a legacy bearer at a public relay.
function privateLan(url: URL) {
  const host = url.hostname;
  return url.protocol === "http:" && Number(url.port) >= 1024 &&
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) &&
    /^\d+\.\d+\.\d+\.\d+$/.test(host) && host.split(".").every(n => Number(n) <= 255);
}
export function permitsNativeTransport(url:URL,init?:RequestInit) {
  if(url.protocol==="https:")return true;
  const headers=new Headers(init?.headers);
  return privateLan(url) && !url.username && !url.password && !url.search && !url.hash &&
    url.pathname==="/bridge" && init?.method==="POST" && init.redirect==="error" && init.credentials==="omit" &&
    !headers.has("authorization") && !headers.has("cookie") && headers.get("content-type")==="application/octet-stream" &&
    /^(?:join|[a-f0-9-]{36})$/.test(headers.get("x-breadboard-session")??"") && init.body instanceof Uint8Array;
}
/** An address a linked computer may move to: the relay or the same private network. */
export function permittedHost(origin: string) {
  try {
    const url = new URL(origin);
    return url.origin === origin && !url.username && !url.password &&
      (/^https:\/\/[a-z0-9-]{7,63}\.trycloudflare\.com$/.test(origin) || privateLan(url));
  } catch { return false; }
}
export const permittedMailbox = (value: unknown): value is string =>
  typeof value === "string" && /^https:\/\/[a-z0-9.-]{4,80}(?::\d{2,5})?\/bb[0-9a-f]{40}$/.test(value);
export function parsePairingUrl(payload: string, browserOrigin?: string) {
  const error = new Error("Use a fresh link from Settings → Connections → Mobile access.");
  if (!payload || payload.length > 2048) throw error;
  let url: URL;
  try {
    url = new URL(payload.trim());
    if (url.protocol === "breadboard-mobile:" && url.host === "pair" && !url.username && !url.password &&
        !url.hash && (!url.pathname || url.pathname === "/") && url.searchParams.size === 1) {
      url = new URL(url.searchParams.get("pairingUrl") || "");
    }
    if (/^exps?:$/.test(url.protocol)) {
      if (browserOrigin || !/^\/go\/[\w-]{24}\/--\/pair$/.test(url.pathname)) throw error;
      if(url.search==="?__expo_disable_fab=1")url.search="";
      url = new URL(url.href.replace(/^exp/, "http"));
      url.pathname = "/";
      if (!url.hash.startsWith("#link=")) throw error;
    }
  } catch { throw error; }
  if ((browserOrigin && url.origin !== browserOrigin) || url.username || url.password ||
      url.pathname !== "/" || url.search) throw error;
  const local = url.hostname === "127.0.0.1" && url.protocol === "http:" && Boolean(browserOrigin);
  const grant = /^#(link|install)=([0-9a-f]{64})$/.exec(url.hash);
  if (grant) {
    const relay = /^https:\/\/[a-z0-9-]{7,63}\.trycloudflare\.com$/.test(url.origin);
    if (grant[1] === "install" && !relay && !local) throw error;
    if (!local && !relay && (browserOrigin || !privateLan(url))) throw error;
    return { host: url.origin, code: grant[2], encrypted: true as const };
  }
  const tailnet = url.protocol === "https:" && /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.ts\.net$/.test(url.hostname);
  if ((!local && !tailnet) || !/^#token=[a-zA-Z0-9_-]{43}$/.test(url.hash)) throw error;
  return { host: url.origin, code: url.hash.slice(7) };
}
