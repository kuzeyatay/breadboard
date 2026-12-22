import * as fs from "node:fs";
import * as path from "node:path";
import { safeStorage, type WebContents } from "electron";
import { showChoiceDialog, showSecretFormDialog } from "./browser-dialogs";
import { loginForField } from "./browser-password-selection";
import { atomicWriteFile } from "./runtime-config";

export const BROWSER_PASSWORDS_FILE = "browser-passwords.json";

interface StoredPassword { origin: string; username: string; secret: string; updatedAt: number }
export interface SavedPasswordSummary { origin: string; username: string }

/** The site a credential belongs to: http(s) origin of the top-level page only. */
export function passwordOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.origin : null;
  } catch { return null; }
}

function canEncrypt(): boolean {
  return safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
}

function secureOrigin(input: string): string | undefined {
  try {
    const url = new URL(input);
    return url.protocol === "https:" && !url.username && !url.password ? url.origin : undefined;
  } catch { return undefined; }
}

/**
 * Saved website sign-ins, encrypted with the OS key (DPAPI on Windows) through
 * safeStorage. Plain-text passwords never reach disk or the settings page.
 */
export class BrowserPasswords {
  private items: StoredPassword[] = [];
  private never = new Set<string>();
  private readonly file: string;
  private writable = true;

  constructor(
    configDir: string,
    private readonly log: (message: string) => void = () => {},
    private readonly changed: () => void = () => {},
  ) {
    this.file = path.join(configDir, BROWSER_PASSWORDS_FILE);
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (saved?.version !== 1 || !Array.isArray(saved.items) || !Array.isArray(saved.never)) throw new Error("Invalid passwords file");
      this.items = saved.items.filter((item: StoredPassword) => typeof item?.origin === "string" &&
        typeof item.username === "string" && typeof item.secret === "string");
      this.never = new Set(saved.never.filter((origin: unknown) => typeof origin === "string"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      // Never overwrite a file we could not read: it holds the person's passwords.
      this.writable = false;
      this.log(`Could not read saved browser passwords: ${String(error)}`);
    }
  }

  list(): SavedPasswordSummary[] {
    return this.items.map(({ origin, username }) => ({ origin, username }))
      .sort((a, b) => a.origin.localeCompare(b.origin) || a.username.localeCompare(b.username));
  }

  /** Decrypted sign-ins for exactly this origin. */
  find(origin: string): Array<{ username: string; password: string }> {
    if (!canEncrypt()) return [];
    return this.items.filter(item => item.origin === origin).flatMap(item => {
      try { return [{ username: item.username, password: safeStorage.decryptString(Buffer.from(item.secret, "base64")) }]; }
      catch { return []; }
    });
  }

  remove(origin: string, username: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter(item => !(item.origin === origin && item.username === username));
    if (this.items.length === before || !this.flush()) return false;
    this.changed();
    return true;
  }

  private flush(): boolean {
    if (!this.writable) return false;
    try {
      atomicWriteFile(this.file, JSON.stringify({ version: 1, items: this.items, never: [...this.never] }));
      return true;
    } catch (error) {
      this.log(`Could not save browser passwords: ${String(error)}`);
      return false;
    }
  }

  private save(origin: string, username: string, password: string): boolean {
    if (!this.writable || !canEncrypt()) return false;
    const previous = this.items;
    try {
      const secret = safeStorage.encryptString(password).toString("base64");
      this.items = previous.filter(item => !(item.origin === origin && item.username === username));
      this.items.push({ origin, username, secret, updatedAt: Date.now() });
      if (this.flush()) {
        this.changed();
        return true;
      }
    } catch { /* Leave the existing vault intact if encryption failed. */ }
    this.items = previous;
    return false;
  }

  async addFromDesktop(contents: WebContents): Promise<void> {
    const values = await showSecretFormDialog(contents, "Add website password",
      "Enter the HTTPS address of the website's sign-in page and the account details.", [
        { name: "site", label: "Website sign-in address" },
        { name: "username", label: "Username or email" },
        { name: "password", label: "Password", type: "password" },
      ], "Save password");
    if (!values) return;
    const origin = secureOrigin(values.site?.trim() ?? "");
    const username = values.username?.trim() ?? "";
    if (origin && values.password && username.length <= 512 && this.save(origin, username, values.password)) return;
    await showChoiceDialog(contents, {
      title: "Password was not saved",
      message: "Use a valid HTTPS address and password. Breadboard needs access to the operating system's credential storage.",
      buttons: ["OK"], cancel: 0, primary: 0,
    });
  }

  /** A login form was submitted: offer to save or update, like Chrome's key icon. */
  async offer(contents: WebContents, origin: string, username: string, password: string): Promise<void> {
    if (!password || password.length > 1_024 || username.length > 512 || this.never.has(origin) || !this.writable) return;
    if (!canEncrypt()) return;
    const existing = this.find(origin).find(item => item.username === username);
    if (existing?.password === password) return;
    // A corner notice, like Chrome's key bubble: signing in is never blocked
    // on it, and it goes away by itself when ignored.
    const { response } = await showChoiceDialog(contents, {
      title: existing ? "Update password?" : "Save password?",
      message: `${existing ? "Update" : "Save"} your password for ${origin.replace(/^https?:\/\//u, "")}?`,
      detail: `${username ? `Username: ${username}\n` : ""}Encrypted with your Windows account. Manage saved passwords in Browser settings.`,
      buttons: ["Never for this site", "Not now", existing ? "Update" : "Save"], cancel: 1, primary: 2,
      corner: true, timeoutMs: 30_000,
    });
    if (response === 0) { this.never.add(origin); this.flush(); return; }
    if (response !== 2) return;
    this.save(origin, username, password);
  }

  /** Narrow, main-frame-only IPC for one browser page. */
  attach(contents: WebContents, assistance?: { allowed: () => boolean; signal: AbortSignal }): void {
    const topOrigin = (frameUrl: string | undefined) => {
      const origin = passwordOrigin(frameUrl ?? "");
      return origin && origin === passwordOrigin(contents.getURL()) ? origin : null;
    };
    // Two-step sign-ins (Microsoft, Google, university SSO) ask for the
    // username on one page and the password on the next, where no username
    // field is left to read. Keep the last one typed on this site, in memory.
    let typed: { origin: string; username: string; at: number } | null = null;
    contents.ipc.on("breadboard:web-password:username", (event, username: unknown) => {
      if (event.senderFrame !== contents.mainFrame || typeof username !== "string" || !username || username.length > 512) return;
      const origin = topOrigin(event.senderFrame?.url);
      if (origin) typed = { origin, username, at: Date.now() };
    });
    contents.ipc.on("breadboard:web-password:submitted", (event, submitted: unknown, password: unknown) => {
      if (event.senderFrame !== contents.mainFrame || typeof submitted !== "string" || typeof password !== "string") return;
      const origin = topOrigin(event.senderFrame?.url);
      const username = submitted || (typed && typed.origin === origin && Date.now() - typed.at < 10 * 60_000 ? typed.username : "");
      if (origin) void this.offer(contents, origin, username, password).catch(error => this.log(`Password save failed: ${String(error)}`));
    });
    contents.ipc.handle("breadboard:web-password:get", (event, field: unknown) => {
      if (event.senderFrame !== contents.mainFrame || typeof field !== "string" || field.length > 512) return null;
      const origin = topOrigin(event.senderFrame?.url);
      if (!origin || !canEncrypt()) return null;
      const match = loginForField(this.items, origin, field, typed);
      if (!match) return null;
      try {
        return { username: match.username, password: safeStorage.decryptString(Buffer.from(match.secret, "base64")) };
      } catch { return null; }
    });

    if (!assistance) return;
    let pending = false;
    contents.ipc.handle("breadboard:web-password:assist", async (event, step: unknown, username: unknown) => {
      const frame = event.senderFrame;
      const start = frame?.url;
      const origin = secureOrigin(start ?? "");
      if (pending || !frame || frame !== contents.mainFrame || !origin || start !== contents.getURL() ||
          !assistance.allowed() || (step !== "username" && step !== "password" && step !== "otp") ||
          typeof username !== "string" || username.length > 512) return null;
      const match = step === "otp" ? undefined : loginForField(this.items, origin, username, typed);
      if (step !== "otp" && (!match || !canEncrypt() || (step === "username" && !match.username))) return null;

      // A prompt is bound to the exact top-level document that requested it.
      const navigation = new AbortController();
      const signal = AbortSignal.any([assistance.signal, navigation.signal]);
      const invalidate = (_event: unknown, _url: string, _inPlace: boolean, main: boolean) => {
        if (main) navigation.abort();
      };
      contents.on("did-start-navigation", invalidate);
      const current = () => !signal.aborted && !contents.isDestroyed() && assistance.allowed() &&
        contents.mainFrame === frame && frame.url === start && contents.getURL() === start;
      pending = true;
      try {
        if (step === "otp") {
          const values = await showSecretFormDialog(contents, "Enter verification code",
            "Enter the one-time code you received for " + origin + ".", [
              { name: "code", label: "One-time code", type: "password" },
            ], "Use code", signal);
          const code = values?.code?.trim();
          return current() && code && /^[a-z0-9 -]{4,32}$/i.test(code) ? { code } : null;
        }
        if (!match) return null;
        const { response } = await showChoiceDialog(contents, {
          title: "Use saved website sign-in",
          message: "Continue signing in to " + origin + "?",
          detail: match.username ? "Account " + match.username : "Use the password saved for this website.",
          buttons: ["Cancel", "Continue"], cancel: 0, primary: 1, timeoutMs: 60_000, signal,
        });
        if (response !== 1 || !current() || !this.items.includes(match)) return null;
        if (match.username) typed = { origin, username: match.username, at: Date.now() };
        if (step === "username") return { username: match.username };
        return { username: match.username, password: safeStorage.decryptString(Buffer.from(match.secret, "base64")) };
      } catch { return null; }
      finally {
        pending = false;
        contents.removeListener("did-start-navigation", invalidate);
      }
    });
    contents.ipc.handle("breadboard:web-password:assist-enabled", event =>
      event.senderFrame === contents.mainFrame && !assistance.signal.aborted);
    // Notify only this protected WebContents. Ordinary tabs never invoke the
    // assistance handler, even if they display the same website.
    contents.on("dom-ready", () => {
      if (!assistance.signal.aborted && secureOrigin(contents.getURL())) {
        contents.send("breadboard:web-password:assist-available");
      }
    });
  }
}
