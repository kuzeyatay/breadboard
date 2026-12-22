import { randomUUID } from "node:crypto";
import type { Extension, Session, WebContents, WebFrameMain } from "electron";
import { extensionOriginId, hasPermission } from "./extension-policy";

interface ExtensionContext {
  contextId: string;
  contextType: string;
  tabId: number;
  windowId: number;
  frameId: number;
  incognito: boolean;
  documentId?: string;
  documentOrigin?: string;
  documentUrl?: string;
}

const filters = {
  contextIds: "contextId", contextTypes: "contextType",
  documentIds: "documentId", documentOrigins: "documentOrigin", documentUrls: "documentUrl",
  tabIds: "tabId", windowIds: "windowId", frameIds: "frameId",
} as const;
const documents = new WeakMap<WebFrameMain, { contextId: string; documentId: string }>();

/** A tab can outlive its frame or navigate while a worker is listing it. */
export function extensionDocument(page: WebContents, session: Session, id: string) {
  try {
    if (page.isDestroyed() || page.session !== session) return;
    const url = page.getURL();
    if (extensionOriginId(url) !== id) return;
    const frame = page.mainFrame;
    const origin = "chrome-extension://" + id;
    if (!frame.isDestroyed() && !frame.detached && frame.origin === origin) return { frame, origin, url };
  } catch { /* The contents or frame finished closing. */ }
}

/**
 * Chromium's getContexts walks all extension frames, even for a worker-only
 * query. Electron's embedded panels have no Chrome view type, which triggers
 * a browser-process diagnostic dump. Enumerate only the caller's own views.
 */
export function extensionContexts(
  extension: Extension,
  session: Session,
  workerContextId: string | undefined,
  views: () => ExtensionContext[],
  contents: () => WebContents[],
  filter: Record<string, unknown> = {},
): ExtensionContext[] {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) throw new Error("Invalid context filter.");
  if (filter.incognito === true) return [];
  if (filter.incognito !== undefined && filter.incognito !== false) throw new Error("Invalid incognito filter.");
  const checks: Array<[keyof ExtensionContext, Set<unknown>]> = [];
  for (const [name, field] of Object.entries(filters)) {
    const values = filter[name];
    if (values === undefined) continue;
    if (!Array.isArray(values)) throw new Error("Invalid extension context filter.");
    checks.push([field, new Set(values)]);
  }
  const types = checks.find(([field]) => field === "contextType")?.[1];
  const wants = (type: string) => !types || types.has(type);
  const contexts: ExtensionContext[] = [];
  if (workerContextId && wants("BACKGROUND")) {
    contexts.push({ contextType: "BACKGROUND", contextId: workerContextId,
      windowId: -1, tabId: -1, frameId: -1, incognito: false });
  }
  const devtools = extension.manifest.devtools_page;
  const offscreen = hasPermission(extension, "offscreen");
  if ((offscreen && wants("OFFSCREEN_DOCUMENT")) || (typeof devtools === "string" && wants("DEVELOPER_TOOLS"))) {
    for (const page of contents()) {
      try {
        if (page.isDestroyed() || page.session !== session || page.getType() !== "remote") continue;
        const document = extensionDocument(page, session, extension.id);
        if (!document) continue;
        const { frame, origin, url } = document;
        const developerTools = typeof devtools === "string" &&
          new URL(url).pathname === new URL(devtools, extension.url).pathname;
        if (!developerTools && !offscreen) continue;
        let ids = documents.get(frame);
        if (!ids) {
          ids = { contextId: randomUUID(), documentId: randomUUID() };
          documents.set(frame, ids);
        }
        contexts.push({ ...ids, contextType: developerTools ? "DEVELOPER_TOOLS" : "OFFSCREEN_DOCUMENT",
          windowId: -1, tabId: -1, frameId: 0, incognito: false, documentUrl: url, documentOrigin: origin });
      } catch { /* A document can finish closing during enumeration. */ }
    }
  }
  if (wants("TAB") || wants("SIDE_PANEL") || wants("POPUP")) contexts.push(...views());
  return contexts.filter(item => checks.every(([key, accepted]) =>
    item[key] !== undefined && accepted.has(item[key])));
}
