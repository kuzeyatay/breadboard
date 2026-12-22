import { randomUUID } from "node:crypto";
import { Notification, type Extension } from "electron";

interface Notice {
  notification: Notification;
  title: string;
  body: string;
  silent: boolean;
  buttons: string[];
}

/** One namespace per extension. Always identify the sender, and never pass
 * paths or remote icon URLs from extension code to the native notification API. */
export class ExtensionNotifications {
  private readonly notices = new Map<string, Notice>();

  constructor(
    private readonly extension: Extension,
    private readonly notify: (name: string, ...args: unknown[]) => void,
  ) {}

  dispose() {
    const current = [...this.notices.values()];
    this.notices.clear();
    for (const { notification } of current) notification.close();
  }

  invoke(method: string, first: unknown, second: unknown) {
    if (method === "notifications.getPermissionLevel") return Notification.isSupported() ? "granted" : "denied";
    if (method === "notifications.getAll") return Object.fromEntries([...this.notices.keys()].map(id => [id, true]));
    const create = method === "notifications.create";
    const id = create && (typeof first !== "string" || !first) ? randomUUID() : first;
    if (typeof id !== "string" || !id || id.length > 500) throw new Error("Invalid notification id.");
    const old = this.notices.get(id);
    if (method === "notifications.clear") {
      if (!old) return false;
      this.notices.delete(id);
      old.notification.close();
      this.notify("notifications.onClosed", id, false);
      return true;
    }
    if (!create && method !== "notifications.update") throw new Error("Unknown notification operation.");
    if (!create && !old) return false;
    if (!Notification.isSupported()) throw new Error("Notifications are unavailable.");
    if (!old && this.notices.size >= 10) throw new Error("Too many active notifications.");
    const options = (create && typeof first === "object" && first ? first : second) as Record<string, unknown> | undefined;
    const previous = create ? undefined : old;
    const title = options?.title ?? previous?.title;
    const body = options?.message ?? previous?.body;
    if (typeof title !== "string" || typeof body !== "string") throw new Error("Expected a notification title and message.");
    const silent = options?.silent === undefined ? previous?.silent ?? false : options.silent === true;
    const buttons = Array.isArray(options?.buttons)
      ? options.buttons.slice(0, 2).map(button => String(button?.title ?? "").slice(0, 80))
      : previous?.buttons ?? [];
    const notification = new Notification({
      title: this.extension.name.slice(0, 80) + " · " + title.slice(0, 200), body: body.slice(0, 2000), silent,
      actions: buttons.map(text => ({ type: "button", text })),
    });
    const current = () => this.notices.get(id)?.notification === notification;
    notification.on("click", () => { if (current()) this.notify("notifications.onClicked", id); });
    notification.on("action", (_event, index) => { if (current()) this.notify("notifications.onButtonClicked", id, index); });
    const end = (byUser: boolean) => {
      if (!current()) return;
      this.notices.delete(id);
      this.notify("notifications.onClosed", id, byUser);
    };
    notification.once("close", () => end(true));
    notification.once("failed", () => end(false));
    this.notices.set(id, { notification, title: title.slice(0, 200), body: body.slice(0, 2000), silent, buttons });
    old?.notification.close();
    try { notification.show(); }
    catch (error) { this.notices.delete(id); throw error; }
    return create ? id : true;
  }
}
