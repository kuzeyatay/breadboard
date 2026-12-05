import * as fs from "node:fs";
import * as path from "node:path";
import { safeStorage, type Cookie, type CookiesSetDetails, type Session } from "electron";
import { atomicWriteFile } from "./runtime-config";
import { readBoundedFile } from "./settings-json";

export const BROWSER_SESSION_COOKIES_FILE = "session-cookies.encrypted";
const MAX_COOKIE_FILE_BYTES = 32 * 1024 * 1024;
const stores = new WeakMap<Session, { store: BrowserSessionPersistence; ready: Promise<void> }>();
class CookieStoreTimeout extends Error {}

async function waitForCookieStore<T>(operation: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new CookieStoreTimeout("Chromium cookie storage did not respond.")), 10_000);
      timer.unref();
    })]);
  } finally { clearTimeout(timer); }
}

function encryptionAvailable(): boolean {
  return safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
}

/** Retain cookie scope and flags without inventing an expiry or widening a host-only cookie. */
function cookieDetails(cookie: Cookie): CookiesSetDetails | null {
  if (!cookie || cookie.session !== true || cookie.expirationDate !== undefined ||
      typeof cookie.name !== "string" || typeof cookie.value !== "string" ||
      typeof cookie.domain !== "string" || !cookie.domain ||
      typeof cookie.path !== "string" || !cookie.path.startsWith("/") ||
      typeof cookie.hostOnly !== "boolean" || typeof cookie.secure !== "boolean" ||
      typeof cookie.httpOnly !== "boolean" ||
      !["unspecified", "no_restriction", "lax", "strict"].includes(cookie.sameSite)) return null;
  const host = cookie.domain.replace(/^\./, "");
  try {
    const url = new URL(`${cookie.secure ? "https" : "http"}://${host}/`);
    if (url.hostname !== host || url.port || url.username || url.password) return null;
    return {
      url: url.href, name: cookie.name, value: cookie.value, path: cookie.path,
      ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
      secure: cookie.secure, httpOnly: cookie.httpOnly, sameSite: cookie.sameSite,
    };
  } catch { return null; }
}

const cookieKey = (cookie: Cookie) => JSON.stringify([cookie.domain, cookie.path, cookie.name]);

/** Electron 33 persists expiring cookies, but explicitly disables native session-cookie
 * persistence. Continue the normal browser session using an OS-encrypted checkpoint.
 * The native jar remains authoritative for expiry, logout, and data clearing. */
class BrowserSessionPersistence {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: Promise<void> | null = null;
  private dirty = false;
  constructor(private readonly session: Session, private readonly file: string,
    private readonly log: (message: string) => void) {}

  private async restoreCheckpoint(): Promise<boolean> {
    let saved: Cookie[];
    try {
      if (!encryptionAvailable()) {
        fs.rmSync(this.file, { force: true });
        this.log("[browser] Session-cookie restoration unavailable: OS encryption is unavailable.");
        return false;
      }
      const bytes = readBoundedFile(this.file, MAX_COOKIE_FILE_BYTES);
      const decoded = JSON.parse(safeStorage.decryptString(Buffer.from(bytes.toString("utf8"), "base64")));
      if (decoded?.version !== 1 || !Array.isArray(decoded.cookies)) throw new Error("Invalid checkpoint");
      saved = decoded.cookies;
    } catch (error) {
      // Decryption errors can include private details. Keep temporarily
      // inaccessible files and replace malformed ones from the native jar.
      this.log("[browser] Session-cookie checkpoint could not be read; using current site data.");
      return !(error as NodeJS.ErrnoException)?.code;
    }
    try {
      const existing = new Set((await waitForCookieStore(this.session.cookies.get({}))).map(cookieKey));
      for (const cookie of saved) {
        const details = cookieDetails(cookie);
        if (!details || existing.has(cookieKey(cookie))) continue;
        try { await waitForCookieStore(this.session.cookies.set(details)); }
        catch (error) {
          if (error instanceof CookieStoreTimeout) throw error;
          this.log("[browser] A saved session cookie could not be restored.");
        }
      }
      return true;
    } catch {
      // A partial native restore must not replace the readable checkpoint.
      this.log("[browser] Chromium could not finish restoring session cookies.");
      return false;
    }
  }

  async restore(): Promise<void> {
    const hadCheckpoint = fs.existsSync(this.file);
    const rewrite = hadCheckpoint && await this.restoreCheckpoint();
    this.session.cookies.on("changed", (_event, _cookie, _cause, removed) => {
      // Persist deletions promptly so signing out cannot resurrect the previous login.
      if (removed) {
        void this.flush().catch(() => this.reportWriteError());
      } else if (!this.timer) {
        this.timer = setTimeout(() => {
          void this.flush().catch(() => this.reportWriteError());
        }, 250);
        this.timer.unref();
      }
    });
    // A first launch has nothing to decrypt or checkpoint. Keep the listener
    // active before inspecting the jar so a concurrent change still gets saved.
    if (rewrite || (!hadCheckpoint && (await waitForCookieStore(this.session.cookies.get({ session: true }))).length > 0)) {
      await this.flush();
    }
  }

  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // Coalesce bursts while serializing fresh reads. A reset during an in-flight
    // write requires one more read, so the final checkpoint cannot resurrect it.
    this.dirty = true;
    this.pending ??= this.drain().finally(() => { this.pending = null; });
    return this.pending;
  }

  private async drain(): Promise<void> {
    while (this.dirty) {
      this.dirty = false;
      const cookies = await waitForCookieStore(this.session.cookies.get({ session: true }));
      if (cookies.length === 0 || !encryptionAvailable()) {
        fs.rmSync(this.file, { force: true });
      } else {
        const encrypted = safeStorage.encryptString(JSON.stringify({ version: 1, cookies }));
        if (4 * Math.ceil(encrypted.length / 3) <= MAX_COOKIE_FILE_BYTES) {
          atomicWriteFile(this.file, encrypted.toString("base64"));
        } else {
          fs.rmSync(this.file, { force: true });
          this.log("[browser] Session-cookie checkpoint exceeds its supported size.");
        }
      }
      this.session.flushStorageData();
      await waitForCookieStore(this.session.cookies.flushStore());
    }
  }

  private reportWriteError(): void {
    this.log("[browser] Browser session data could not be saved.");
  }
}

/** Await before creating browser views, agent pages, extensions or restored tabs. */
export async function restoreBrowserSession(browserSession: Session,
  log: (message: string) => void = () => {}): Promise<void> {
  if (!browserSession.isPersistent() || !browserSession.storagePath) return;
  const previous = stores.get(browserSession);
  if (previous) return previous.ready;
  const store = new BrowserSessionPersistence(browserSession,
    path.join(browserSession.storagePath, BROWSER_SESSION_COOKIES_FILE), log);
  const ready = store.restore().catch(() => { log("[browser] Browser session persistence could not be initialized."); });
  stores.set(browserSession, { store, ready });
  return ready;
}

export async function flushBrowserSession(browserSession: Session): Promise<void> {
  const current = stores.get(browserSession);
  if (current) {
    await waitForCookieStore(current.ready);
    await waitForCookieStore(current.store.flush());
  }
  else {
    browserSession.flushStorageData();
    await waitForCookieStore(browserSession.cookies.flushStore());
  }
}
