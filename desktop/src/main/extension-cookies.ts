import type { Cookie, CookiesGetFilter, Extension, Session } from "electron";
import { hasPageAccess, hasPermission } from "./extension-policy";

const storeId = "0";
const sameSites = new Set(["unspecified", "no_restriction", "lax", "strict"]);

function cookieScope(cookie: Pick<Cookie, "domain" | "secure" | "path">) {
  const domain = cookie.domain?.replace(/^\./, "");
  if (!domain || /[\s/@\\?#]/.test(domain)) return [];
  const host = domain.includes(":") && !domain.startsWith("[") ? "[" + domain + "]" : domain;
  const path = cookie.path?.startsWith("/") ? cookie.path : "/";
  return (cookie.secure ? ["https"] : ["https", "http"]).map(scheme => scheme + "://" + host + path);
}

/** Chromium's cookie store is partition-scoped. The public store id here
 * always means the regular web partition, never the Electron default session. */
export class ExtensionCookies {
  constructor(
    private readonly session: Session,
    private readonly tabIds: () => number[],
    private readonly allowed: (url: string) => boolean,
  ) {}

  visible(extension: Extension, cookie: Cookie) {
    return hasPermission(extension, "cookies") && cookieScope(cookie).some(url => this.allowed(url) && hasPageAccess(extension, url));
  }

  private url(extension: Extension, input: unknown): string {
    if (typeof input !== "string" || input.length > 32768) throw new Error("Invalid cookie URL.");
    const url = new URL(input);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || !this.allowed(url.href) || !hasPageAccess(extension, url.href)) {
      throw new Error("No host permission for this cookie URL.");
    }
    return url.href;
  }

  async invoke(extension: Extension, method: string, details: any = {}) {
    if (method === "cookies.getAllCookieStores") return [{ id: storeId, tabIds: this.tabIds() }];
    if (!details || typeof details !== "object" || (details.storeId !== undefined && details.storeId !== storeId)) {
      throw new Error("Unknown cookie store.");
    }
    if (details.partitionKey !== undefined) throw new Error("Partitioned cookies are unavailable in this profile.");
    const name = details.name;
    if ((method !== "cookies.getAll" && method !== "cookies.set" && typeof name !== "string") ||
        (name !== undefined && typeof name !== "string")) throw new Error("Invalid cookie name.");
    const filter: CookiesGetFilter = {};
    if (details.url !== undefined || method !== "cookies.getAll") filter.url = this.url(extension, details.url);
    for (const key of ["name", "domain", "path"] as const) {
      if (details[key] !== undefined && typeof details[key] !== "string") throw new Error("Invalid cookie " + key + ".");
      if (details[key] !== undefined) filter[key] = details[key];
    }
    for (const key of ["session", "secure", "httpOnly"] as const) {
      if (details[key] !== undefined && typeof details[key] !== "boolean") throw new Error("Invalid cookie " + key + ".");
      if (details[key] !== undefined) filter[key] = details[key];
    }
    const jar = this.session.cookies;
    if (method === "cookies.set") {
      const { domain, secure, httpOnly, path } = filter;
      const { value = "", expirationDate, sameSite = "unspecified" } = details;
      if (!sameSites.has(sameSite) || typeof value !== "string" || (expirationDate !== undefined && !Number.isFinite(expirationDate))) {
        throw new Error("Invalid cookie attributes.");
      }
      const url = filter.url!;
      if (domain && !this.visible(extension, { domain, secure, path, value, name: name ?? "", sameSite })) {
        throw new Error("No host permission for this cookie domain.");
      }
      await jar.set({ url, domain, name: name ?? "", path, secure, httpOnly, value, expirationDate, sameSite });
      filter.name = name ?? "";
      delete filter.url; // An explicit cookie path can differ from the request path.
      filter.domain = domain?.replace(/^\./, "") ?? new URL(url).hostname;
    }
    const matches = (await jar.get(filter)).filter(cookie => this.visible(extension, cookie))
      .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0));
    if (method === "cookies.getAll") return matches.map(cookie => ({ ...cookie, storeId }));
    const first = method === "cookies.set"
      ? matches.find(cookie => cookie.domain?.replace(/^\./, "") === filter.domain) : matches[0];
    if (!first) return null;
    if (method === "cookies.remove") {
      await jar.remove(filter.url!, name);
      return { storeId, name, url: filter.url };
    }
    return { ...first, storeId };
  }
}
