import type { Extension, MessageBoxOptions } from "electron";
import { browserApis } from "../shared/extension-api";

export interface PermissionSet { permissions: string[]; origins: string[] }
const grants = new WeakMap<Extension, PermissionSet>();

function strings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string"))] : [];
}

function declarations(extension: Extension, optional = false): PermissionSet {
  const keys = strings(extension.manifest[optional ? "optional_permissions" : "permissions"]);
  const origins = keys.filter(p => p === "<all_urls>" || p.includes("://"));
  return {
    permissions: keys.filter(p => !origins.includes(p)),
    origins: [...new Set([...origins, ...strings(extension.manifest[optional ? "optional_host_permissions" : "host_permissions"])])],
  };
}

function parsePattern(pattern: string) {
  if (pattern === "<all_urls>") return { scheme: "*", host: "*" };
  const match = /^(\*|https?):\/\/(\*|(?:\*\.)?[a-z0-9._-]+|\[[0-9a-f:]+\])\/[^\s]*$/i.exec(pattern);
  return match && { scheme: match[1]!.toLowerCase(), host: match[2]!.toLowerCase() };
}

// Compare entire requested scopes. Testing one example URL would let a
// narrower declaration grant a broader wildcard such as https://*/*.
export function coversOrigin(granted: string, requested: string) {
  if (requested === granted || granted === "<all_urls>") return true;
  if (requested === "<all_urls>") return false;
  const outer = parsePattern(granted), inner = parsePattern(requested);
  return !!(outer && inner && (outer.scheme === "*" || outer.scheme === inner.scheme) &&
    (outer.host === "*" || outer.host === inner.host ||
      (outer.host.startsWith("*.") && (inner.host === outer.host.slice(2) || inner.host.endsWith(outer.host.slice(1))))));
}

export function additionalPermissions(extension: Extension): PermissionSet {
  return grants.get(extension) ?? { permissions: [], origins: [] };
}

const supported = new Set([...Object.values(browserApis).flatMap(api => api.permission ?? []),
  "tabs", "activeTab", "downloads.open"]);
// Permissions whose enforcement belongs to the Chromium process itself cannot
// be elevated by a JavaScript grant. Preserve Chromium's required permissions.
for (const name of ["debugger", "storage", "scripting"]) supported.delete(name);

function sanitize(extension: Extension, input: PermissionSet): PermissionSet {
  const declared = declarations(extension, true);
  return {
    permissions: strings(input.permissions).filter(p => supported.has(p) && declared.permissions.includes(p)),
    origins: strings(input.origins).filter(p => parsePattern(p) && declared.origins.some(pattern => coversOrigin(pattern, p))),
  };
}

function request(value: any): PermissionSet {
  const read = (list: unknown) => {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.length > 128 || list.some(p => typeof p !== "string" || !p || p.length > 4096 ||
        /[\x00-\x1f\u007f\u202a-\u202e\u2066-\u2069]/.test(p))) throw new Error("Invalid extension permission request.");
    return strings(list);
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected extension permissions.");
  return { permissions: read(value.permissions), origins: read(value.origins) };
}

function difference(requested: PermissionSet, available: PermissionSet): PermissionSet {
  return {
    permissions: requested.permissions.filter(p => !available.permissions.includes(p)),
    origins: requested.origins.filter(p => !available.origins.some(pattern => coversOrigin(pattern, p))),
  };
}

function empty(set: PermissionSet) { return !set.permissions.length && !set.origins.length; }

export function extensionLabel(ext: Extension) {
  return ext.name.replace(/[\x00-\x1f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 100) || ext.id;
}

/** One permission store per loaded extension. Restores only declared,
 * approved optional access. The original manifest always remains intact. */
export class ExtensionPermissions {
  private readonly required: PermissionSet;
  private asking = false;
  constructor(private readonly extension: Extension, saved: unknown, private readonly changed: (name: string, details: PermissionSet) => void) {
    this.required = declarations(extension);
    grants.set(extension, sanitize(extension, (saved ?? {}) as PermissionSet));
  }

  private get optional() { return additionalPermissions(this.extension); }

  all(): PermissionSet {
    const { permissions, origins } = this.optional;
    return {
      permissions: [...new Set([...this.required.permissions, ...permissions])],
      origins: [...new Set([...this.required.origins, ...origins])],
    };
  }

  async invoke(method: string, value: unknown, confirm: (prompt: MessageBoxOptions) => Promise<boolean>) {
    if (method === "permissions.getAll") return this.all();
    const requested = request(value);
    const missing = difference(requested, this.all());
    if (method === "permissions.contains") return empty(missing);
    if (method === "permissions.remove") {
      const current = this.optional;
      const removed = {
        permissions: current.permissions.filter(p => requested.permissions.includes(p)),
        origins: current.origins.filter(p => requested.origins.some(pattern => coversOrigin(pattern, p))),
      };
      if (empty(removed)) return false;
      grants.set(this.extension, difference(current, removed));
      this.changed("permissions.onRemoved", removed);
      return true;
    }
    if (method !== "permissions.request") throw new Error("Unknown permission request.");
    if (empty(missing)) return true;
    const grant = sanitize(this.extension, missing);
    if (grant.permissions.length !== missing.permissions.length || grant.origins.length !== missing.origins.length) {
      throw new Error("The requested access is unavailable or was not declared as optional.");
    }
    if (this.asking) throw new Error("A permission prompt is already open for this extension.");
    this.asking = true;
    try {
      const access = [...grant.permissions, ...grant.origins].join("\n• ");
      if (!await confirm({
        type: "question", title: "Extension permissions",
        message: "Allow " + extensionLabel(this.extension) + " additional access?",
        detail: "Requested permissions\n• " + access + "\n\nExtension ID " + this.extension.id,
        buttons: ["Allow", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
      })) return false;
      const current = this.optional;
      grants.set(this.extension, {
        permissions: [...current.permissions, ...grant.permissions],
        origins: [...current.origins, ...grant.origins],
      });
      this.changed("permissions.onAdded", grant);
      return true;
    } finally { this.asking = false; }
  }
}
