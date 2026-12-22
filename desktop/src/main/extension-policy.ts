import type { Extension, MessageBoxOptions } from "electron";
import { isBrowserExtensionId } from "./browser-extensions";
import { additionalPermissions } from "./extension-permissions";

export function extensionOriginId(url: string): string | undefined {
  try {
    const { protocol, hostname, port, username, password } = new URL(url);
    if (protocol === "chrome-extension:" && isBrowserExtensionId(hostname) && !port && !username && !password) return hostname;
  } catch { /* Missing or invalid frame URL. */ }
  return undefined;
}

export function extensionPageUrl(id: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 4096) throw new Error("Missing extension page.");
  const url = new URL(value, "chrome-extension://" + id + "/");
  if (extensionOriginId(url.href) !== id) throw new Error("An extension can only display its own pages.");
  return url.href;
}

export function hasPermission(extension: Extension, permission: string): boolean {
  const permissions: unknown = extension.manifest.permissions;
  return (Array.isArray(permissions) && permissions.includes(permission)) || additionalPermissions(extension).permissions.includes(permission);
}

/** Present requested access in a browser-owned dialog, never in the store's
 * document. Optional grants are deliberately absent from the install prompt. */
export function extensionInstallPrompt(id: string, manifest: Record<string, unknown>): MessageBoxOptions {
  const clean = (value: string) => value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 100);
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((s): s is string => typeof s === "string") : [];
  const name = clean(String(manifest.name ?? ""));
  const permissions = new Set(strings(manifest.permissions));
  const scripts = Array.isArray(manifest.content_scripts) ? manifest.content_scripts : [];
  const sites = new Set([
    ...strings(manifest.host_permissions), ...scripts.flatMap(script => strings(script?.matches)),
    ...[...permissions].filter(p => p === "<all_urls>" || p.includes("://")),
  ]);
  const access = ["Manage regular browser tabs"];
  if (sites.size) {
    const all = [...sites].some(site => ["<all_urls>", "*://*/*", "https://*/*", "http://*/*"].includes(site));
    const patterns = [...sites].slice(0, 3).map(clean).join(", ");
    access.push(all ? "Read and change data on websites you visit" :
      "Access websites matching " + patterns + (sites.size > 3 ? " and " + (sites.size - 3) + " more patterns" : ""));
  } else if (permissions.has("activeTab")) access.push("Access the current page when you use the extension");
  if (permissions.has("tabs") || permissions.has("webNavigation")) access.push("See the pages you visit");
  if (["history", "sessions", "topSites"].some(p => permissions.has(p))) access.push("Read browsing history");
  if (permissions.has("bookmarks")) access.push("Read bookmarks and request changes to the bookmarks bar");
  if (permissions.has("downloads")) access.push("Start and manage downloads");
  if (permissions.has("cookies")) access.push("Access website cookies");
  if (permissions.has("notifications")) access.push("Show notifications");
  if ([...permissions].some(p => /^(webRequest|declarativeNetRequest|proxy)/.test(p))) access.push("Monitor or filter network requests");
  if (permissions.has("clipboardRead")) access.push("Read the clipboard");
  if (permissions.has("debugger")) access.push("Request permission to inspect and control regular web pages");
  if (permissions.has("nativeMessaging")) access.push("Communicate with compatible native applications");
  return {
    type: "question", title: "Add extension", message: "Add " + (!name || /^__MSG_/i.test(name) ? "this extension" : name) + " to Breadboard?",
    detail: "Requested access\n• " + access.join("\n• ") + "\n\nExtension ID " + id,
    buttons: ["Add extension", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
  };
}

/** Chrome match patterns on regular browser tabs. Wildcards are literal glob
 * separators. Never compile extension-supplied expressions in the main process. */
export function matchesPage(pattern: unknown, input: string): boolean {
  if (typeof pattern !== "string" || pattern.length > 4096) return false;
  let url: URL;
  try { url = new URL(input); } catch { return false; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (pattern === "<all_urls>") return true;
  const match = /^(\*|https?):\/\/([^/]+)(\/.*)$/i.exec(pattern);
  if (!match || (match[1] !== "*" && match[1] + ":" !== url.protocol)) return false;
  const host = match[2]!.toLowerCase();
  if (host !== "*" && host !== url.hostname && host !== url.host &&
      !(host.startsWith("*.") && (url.hostname === host.slice(2) || url.hostname.endsWith(host.slice(1))))) return false;
  const pathname = url.pathname + url.search;
  const pieces = match[3]!.split("*");
  if (pieces.length === 1) return pathname === pieces[0];
  const start = pieces.shift()!, end = pieces.pop()!;
  if (!pathname.startsWith(start) || !pathname.endsWith(end)) return false;
  let offset = start.length;
  for (const piece of pieces) {
    const at = pathname.indexOf(piece, offset);
    if (at < 0) return false;
    offset = at + piece.length;
  }
  return offset <= pathname.length - end.length;
}

export function hasPageAccess(extension: Extension, url: string): boolean {
  const patterns: unknown = extension.manifest.manifest_version === 2 ? extension.manifest.permissions : extension.manifest.host_permissions;
  return (Array.isArray(patterns) && patterns.some(pattern => matchesPage(pattern, url))) ||
    additionalPermissions(extension).origins.some(pattern => matchesPage(pattern, url));
}
