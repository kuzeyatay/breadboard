import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { renameWithRetrySync } from "./atomic-file";
import { BROWSER_EXTENSIONS_DIRECTORY, isBrowserExtensionId, MAX_EXTENSION_UNPACKED_BYTES } from "./browser-extensions";

// This function runs in the extension's own isolated content-script world.
// Only its own service worker can service the storage port. Nothing is placed
// on the website's window and the script has no access to Electron or IPC.
function contentStorage(channel: string) {
  const api = (globalThis as any).chrome;
  const storage = api?.storage;
  const area = storage?.sync;
  if (!api?.runtime?.id || !area || area[channel]) return;
  // The host never loads extensions in a private partition.
  api.extension ??= { inIncognitoContext: false };
  Object.defineProperty(area, channel, { value: true });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const listeners = new Set<(changes: unknown, area: string) => void>();
  const syncListeners = new Set<(changes: unknown) => void>();
  let seq = 0, port: any;
  const connect = () => {
    if (port) return port;
    const active = api.runtime.connect({ name: channel });
    active.onDisconnect.addListener(() => {
      const error = new Error(api.runtime.lastError?.message ?? "The extension worker disconnected.");
      if (port !== active) return;
      port = undefined;
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
    });
    active.onMessage.addListener((message: any) => {
      if (message.changes) {
        for (const listener of listeners) {
          try { listener(message.changes, "sync"); } catch (error) { console.error(error); }
        }
        for (const listener of syncListeners) {
          try { listener(message.changes); } catch (error) { console.error(error); }
        }
        return;
      }
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error));
      else waiter.resolve(message.value);
    });
    return port = active;
  };
  const supported = area.getBytesInUse(null).then(() => true, () => false);
  for (const [target, set] of [[storage, listeners], [area, syncListeners]] as const) {
    const event = target.onChanged;
    if (!event) continue;
    const add = event.addListener.bind(event);
    const remove = event.removeListener.bind(event);
    event.addListener = (fn: any) => {
      add(fn);
      set.add(fn);
      void supported.then((native: boolean) => { if (!native) connect(); }).catch(console.warn);
    };
    event.removeListener = (fn: any) => { remove(fn); set.delete(fn); };
  }
  for (const method of ["get", "getKeys", "getBytesInUse", "set", "remove", "clear"]) {
    const native = area[method]?.bind(area);
    area[method] = (...args: any[]) => {
      const callback = typeof args.at(-1) === "function" ? args.pop() : undefined;
      const result = supported.then((available: boolean) => {
        if (available && native) return native(...args);
        return new Promise((resolve, reject) => {
          const id = ++seq;
          const destination = connect();
          pending.set(id, { resolve, reject });
          try { destination.postMessage({ id, method, args }); }
          catch (error) { pending.delete(id); reject(error); }
        });
      });
      if (!callback) return result;
      result.then(callback, (error: Error) => {
        const previous = Object.getOwnPropertyDescriptor(api.runtime, "lastError");
        if (previous?.configurable !== false) Object.defineProperty(api.runtime, "lastError", { configurable: true, value: { message: error.message } });
        try { callback(); }
        finally {
          if (previous) Object.defineProperty(api.runtime, "lastError", previous);
          else delete api.runtime.lastError;
        }
      });
    };
  }
  const browser = (globalThis as any).browser;
  if (browser && browser !== api && browser.runtime?.id === api.runtime.id) {
    browser.storage = storage;
    browser.extension ??= api.extension;
  }
}

const bootstrap = "(" + contentStorage.toString() + ")('breadboard:content-storage');";
const bootstrapName = "breadboard-content-storage.js";

// Store installs replace the whole directory, even for the same version.
// Check the identity of that installation as well as both generated files.
// Development folders can change at any time and always get a fresh copy.
async function installedBootstrap(root: string, source: string) {
  const id = path.basename(source);
  if (!isBrowserExtensionId(id) || path.dirname(source) !== path.resolve(root, "..", BROWSER_EXTENSIONS_DIRECTORY)) return;
  const stat = await fs.promises.lstat(path.join(source, "manifest.json"), { bigint: true });
  if (!stat.isFile()) return;
  return bootstrap + "\n// " + [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs].join("-");
}

async function preparedCopyMatches(folder: string, script: string, manifest: string) {
  try {
    if (!(await fs.promises.lstat(folder)).isDirectory()) return false;
    for (const [file, text] of [[bootstrapName, script], ["manifest.json", manifest]] as const) {
      const filename = path.join(folder, file);
      const stat = await fs.promises.lstat(filename);
      if (!stat.isFile() || stat.size !== Buffer.byteLength(text) || await fs.promises.readFile(filename, "utf8") !== text) return false;
    }
    return true;
  } catch { return false; }
}

/** Prepend the storage adapter to the declared ISOLATED script lists, without
 * expanding any match patterns, modifying extension JS or writing to the
 * selected source directory. Use a stable path when no manifest key exists. */
export class ExtensionContent {
  private readonly sources = new Map<string, string>();
  constructor(private readonly directory: string) {}

  sourcePath(folder: string) { return this.sources.get(path.resolve(folder)) ?? folder; }

  removeCopy(folder: string) {
    const ready = path.resolve(folder);
    // Only retire a generated directory tracked by this host. Never delete
    // the extension folder the user picked or the original store package.
    if (!this.sources.delete(ready)) return;
    const retired = ready + "." + randomUUID() + ".removed";
    try { renameWithRetrySync(ready, retired); }
    catch { return; }
    void fs.promises.rm(retired, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }

  async prepare(folder: string, restoring = false) {
    const source = path.resolve(this.sourcePath(folder));
    const file = path.join(source, "manifest.json");
    const text = await fs.promises.readFile(file, "utf8");
    const manifest = JSON.parse(text);
    if (!manifest.background?.service_worker || !manifest.permissions?.includes("storage") ||
        !Array.isArray(manifest.content_scripts)) return source;
    const scripts = manifest.content_scripts.filter((item: any) =>
      (!item.world || item.world === "ISOLATED") && Array.isArray(item.js) && item.js.length);
    if (!scripts.length || fs.existsSync(path.join(source, bootstrapName))) return source;
    const root = path.resolve(this.directory);
    const relative = path.relative(fs.realpathSync(source), root);
    if (!path.isAbsolute(relative) && !relative.startsWith(".." + path.sep) && relative !== "..") {
      throw new Error("Cannot prepare an extension containing the browser profile.");
    }
    const key = createHash("sha256").update(source).digest("hex");
    const ready = path.join(root, "scripts-" + key);
    for (const item of scripts) item.js.unshift(bootstrapName);
    const preparedManifest = JSON.stringify(manifest);
    const installed = await installedBootstrap(root, source);
    if (restoring && installed && await preparedCopyMatches(ready, installed, preparedManifest)) {
      this.sources.set(ready, source);
      return ready;
    }
    await fs.promises.mkdir(root, { recursive: true });
    const staging = await fs.promises.mkdtemp(path.join(root, ".scripts-"));
    const previous = staging + ".previous";
    try {
      let size = 0, files = 0;
      await fs.promises.cp(source, staging, {
        recursive: true,
        filter: async filename => {
          const stat = await fs.promises.lstat(filename);
          if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw new Error("Unsupported extension file.");
          if (stat.isFile() && (++files > 20_000 || (size += stat.size) > MAX_EXTENSION_UNPACKED_BYTES)) throw new Error("Extension is too large.");
          return true;
        },
      });
      await fs.promises.writeFile(path.join(staging, bootstrapName), installed ?? bootstrap, { flag: "wx" });
      await fs.promises.writeFile(path.join(staging, "manifest.json"), preparedManifest);
      const replace = fs.existsSync(ready);
      if (replace) renameWithRetrySync(ready, previous);
      try { renameWithRetrySync(staging, ready); }
      catch (error) {
        if (replace) renameWithRetrySync(previous, ready);
        throw error;
      }
      if (replace) void fs.promises.rm(previous, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
      this.sources.set(ready, source);
      return ready;
    } catch (error) {
      await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
      throw error;
    }
  }
}
