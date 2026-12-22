import type { ContextMenuParams, MenuItemConstructorOptions } from "electron";
import { matchesPage } from "./extension-policy";

type MenuId = string | number;
interface Item {
  id: MenuId;
  parentId?: MenuId;
  type: "normal" | "checkbox" | "radio" | "separator";
  title: string;
  contexts: string[];
  documentUrlPatterns?: string[];
  targetUrlPatterns?: string[];
  checked: boolean;
  enabled: boolean;
  visible: boolean;
}

function strings(value: unknown): string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 200 || !value.every(entry => typeof entry === "string" && entry.length <= 4096)) {
    throw new Error("Invalid context menu patterns or contexts.");
  }
  return value;
}

function validId(id: unknown): id is MenuId {
  return typeof id === "string" ? id.length > 0 && id.length <= 500 : Number.isSafeInteger(id);
}

function applicable(item: Item, params: ContextMenuParams): boolean {
  const { mediaType, linkURL, isEditable, selectionText, srcURL } = params;
  if (params.formControlType === "input-password" || !item.visible) return false;
  const frame = params.frameURL || params.pageURL;
  if (item.documentUrlPatterns && !item.documentUrlPatterns.some(pattern => matchesPage(pattern, frame))) return false;
  if (item.targetUrlPatterns && !item.targetUrlPatterns.some(pattern => matchesPage(pattern, srcURL) || matchesPage(pattern, linkURL))) return false;
  const contexts = new Set(["all"]);
  if (selectionText) contexts.add("selection");
  if (linkURL) contexts.add("link");
  if (isEditable) contexts.add("editable");
  if (["video", "audio", "image"].includes(mediaType)) contexts.add(mediaType);
  if (contexts.size === 1) contexts.add("page");
  if (params.frame?.parent || frame !== params.pageURL) contexts.add("frame");
  return item.contexts.some(context => contexts.has(context));
}

function forAction(item: Item): boolean {
  return item.visible && item.contexts.some(context => ["action", "browser_action", "page_action"].includes(context));
}

/** Registration belongs to the extension, even while Chromium suspends its worker. */
export class ExtensionMenus {
  private readonly items = new Map<MenuId, Item>();

  constructor(saved?: unknown) {
    if (Array.isArray(saved)) for (const item of saved) {
      try { this.set(item); } catch { /* Skip stale entries from a previous version. */ }
    }
  }

  // An update can move an item under a parent created later. Serialize
  // parents first so a restart restores the same tree.
  snapshot(): Item[] {
    const tree = new Map<MenuId | undefined, Item[]>();
    for (const item of this.items.values()) {
      const siblings = tree.get(item.parentId) ?? [];
      siblings.push(item);
      tree.set(item.parentId, siblings);
    }
    const ordered: Item[] = [];
    const visit = (parent?: MenuId) => {
      for (const item of tree.get(parent) ?? []) { ordered.push(item); visit(item.id); }
    };
    visit();
    return ordered;
  }

  private set(value: Partial<Item>, previous?: Item): void {
    const id = previous?.id ?? value.id;
    if (!validId(id)) throw new Error("Invalid menu item id.");
    if (!previous && (this.items.has(id) || this.items.size >= 256)) throw new Error("Duplicate menu id or menu limit reached.");
    const { parentId, type = "normal", title = "", contexts, targetUrlPatterns, documentUrlPatterns, checked, visible, enabled } = { ...previous, ...value };
    if (!["normal", "checkbox", "radio", "separator"].includes(type) || typeof title !== "string" || (!title && type !== "separator")) {
      throw new Error("Invalid menu item.");
    }
    if (previous && type !== "normal" && [...this.items.values()].some(child => child.parentId === id)) {
      throw new Error("A parent must be a normal menu item.");
    }
    let ancestor = parentId;
    for (let depth = 0; ancestor !== undefined; depth++) {
      const parent = this.items.get(ancestor);
      if (!parent || parent.type !== "normal" || ancestor === id || depth >= 12) throw new Error("Invalid context menu parent.");
      ancestor = parent.parentId;
    }
    this.items.set(id, {
      id, parentId, type, title: title.slice(0, 500), contexts: strings(contexts) ?? ["page"],
      documentUrlPatterns: strings(documentUrlPatterns), targetUrlPatterns: strings(targetUrlPatterns),
      checked: Boolean(checked), visible: visible !== false, enabled: enabled !== false,
    });
  }

  change(method: string, args: unknown[]): void {
    const [id, changes] = args;
    if (method === "create" && id && typeof id === "object") return this.set(id);
    if (method === "removeAll") return this.items.clear();
    const item = validId(id) && this.items.get(id);
    if (!item) throw new Error("Unknown menu item.");
    if (method === "update" && changes && typeof changes === "object") return this.set(changes, item);
    if (method !== "remove") throw new Error("Invalid menu operation.");
    this.items.delete(item.id);
    for (const child of this.items.values()) if (child.parentId === item.id) this.change("remove", [child.id]);
  }

  private available(item: Item, params?: ContextMenuParams): boolean {
    for (let node: Item | undefined = item; node; node = node.parentId === undefined ? undefined : this.items.get(node.parentId)) {
      if (!node.enabled || node.type === "separator" || !(params ? applicable(node, params) : forAction(node))) return false;
    }
    return true;
  }

  actions() {
    if (!this.items.size) return [];
    const parents = new Set([...this.items.values()].map(item => item.parentId));
    return this.snapshot().filter(item => !parents.has(item.id) && this.available(item)).map(item => ({
      id: String(item.id), title: item.title,
      ...(["checkbox", "radio"].includes(item.type) ? { checked: item.checked } : {}),
    }));
  }

  template(params: ContextMenuParams, select: (id: MenuId) => void): MenuItemConstructorOptions[] {
    const items = this.snapshot().filter(item => applicable(item, params));
    const build = (parentId?: MenuId): MenuItemConstructorOptions[] =>
      items.filter(item => item.parentId === parentId).map(item => {
        if (item.type === "separator") return { type: "separator" };
        const submenu = build(item.id);
        const label = item.title.replace(/%s/g, () => params.selectionText.slice(0, 80)).replace(/&/g, "&&");
        return { label, enabled: item.enabled, ...(submenu.length ? { submenu } : {
          type: item.type, checked: item.checked, click: () => select(item.id),
        }) };
      });
    return build();
  }

  click(id: MenuId, params?: ContextMenuParams) {
    const item = params ? this.items.get(id) : this.snapshot().find(entry => String(entry.id) === id && forAction(entry));
    if (!item || !this.available(item, params)) throw new Error("Unavailable menu item.");
    const wasChecked = item.checked;
    if (item.type === "checkbox") item.checked = !wasChecked;
    if (item.type === "radio") {
      for (const peer of this.items.values()) if (peer.type === "radio" && peer.parentId === item.parentId) peer.checked = peer === item;
    }
    return {
      menuItemId: item.id, parentMenuItemId: item.parentId,
      ...(["checkbox", "radio"].includes(item.type) ? { wasChecked, checked: item.checked } : {}),
      ...(params ? {
        editable: params.isEditable, pageUrl: params.pageURL, frameUrl: params.frameURL || undefined,
        frameId: params.frame?.parent ? params.frame.frameTreeNodeId : 0,
        linkUrl: params.linkURL || undefined, srcUrl: params.srcURL || undefined,
        mediaType: params.mediaType === "none" ? undefined : params.mediaType,
        selectionText: params.selectionText.slice(0, 100_000) || undefined,
      } : { editable: false }),
    };
  }
}
