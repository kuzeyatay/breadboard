// Older Chromium extensions use the asynchronous sandboxed FileSystem API.
// Some Electron builds expose the function but reject the chrome-extension:
// scheme. Back these private files with the extension origin's own IndexedDB.
// No Node filesystem access, renderer IPC, OS picker or native window is used.
export function installExtensionFilesystem() {
  const scope = globalThis as any;
  if (location.protocol !== "chrome-extension:" || !scope.chrome?.runtime?.id ||
      location.hostname !== scope.chrome.runtime.id || typeof indexedDB === "undefined") return;
  const native = scope.requestFileSystem ?? scope.webkitRequestFileSystem;
  if (typeof native !== "function") return;
  type Item = { path: string; parent: string; changed: number; data?: Blob };
  type Callback = (value: any) => void;
  type Failure = (error: unknown) => void;
  type Options = { create?: boolean; exclusive?: boolean };
  const error = (name: string) => new DOMException(name, name);
  const callbacks = (work: Promise<unknown>, ok?: Callback, fail?: Failure) => {
    void work.then(value => ok?.(value), reason => fail?.(reason));
  };
  const request = <T>(job: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    job.onsuccess = () => resolve(job.result);
    job.onerror = () => reject(job.error);
  });
  const absolute = (dir: string, value: string) => {
    if (typeof value !== "string" || /[\0\\]/.test(value)) throw error("InvalidModificationError");
    const parts = value.startsWith("/") ? [] : dir.split("/").filter(Boolean);
    for (const part of value.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.length) throw error("SecurityError");
        parts.pop();
      } else parts.push(part);
    }
    return "/" + parts.join("/");
  };
  const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
  const filesystems = new Map<number, Promise<any>>();
  const prefix = "filesystem:" + location.origin + "/";
  async function create(type: number) {
    const name = type === 1 ? "persistent" : "temporary";
    const open = indexedDB.open("breadboard:extension-files:" + name, 1);
    open.onupgradeneeded = () => {
      const entries = open.result.createObjectStore("entries", { keyPath: "path" });
      entries.createIndex("parent", "parent");
      entries.put({ path: "/", parent: "", changed: Date.now() });
    };
    const db = await request(open);
    db.onversionchange = () => { db.close(); filesystems.delete(type); };
    const transaction = <T>(write: boolean, work: (store: IDBObjectStore) => Promise<T>) => new Promise<T>((resolve, reject) => {
      const tx = db.transaction("entries", write ? "readwrite" : "readonly");
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error ?? error("AbortError"));
      void work(tx.objectStore("entries")).then(value => { result = value; }, e => {
        reject(e);
        try { tx.abort(); } catch { /* Already aborted. */ }
      });
    });
    const read = async (store: IDBObjectStore, path: string): Promise<Item> => {
      const item = await request(store.get(path));
      if (!item) throw error("NotFoundError");
      return item;
    };
    const filesystem: any = { name: location.origin + ":" + name };
    function entry(original: Item): any {
      let item = original;
      const path = item.path;
      const label = path.slice(path.lastIndexOf("/") + 1);
      const dir = !item.data;
      const refresh = async () => item = await transaction(false, store => read(store, path));
      const child = (value: string, opts: Options, directory: boolean) => transaction(!!opts?.create, async store => {
        const key = absolute(path, value);
        let found: Item | undefined = await request(store.get(key));
        if (found) {
          if (opts?.create && opts.exclusive) throw error("InvalidModificationError");
          if (directory === !!found.data) throw error("TypeMismatchError");
        } else {
          if (!opts?.create) throw error("NotFoundError");
          const parent = parentOf(key);
          if ((await read(store, parent)).data) throw error("TypeMismatchError");
          found = { path: key, parent, changed: Date.now(), ...(!directory && { data: new Blob() }) };
          await request(store.add(found));
        }
        return entry(found);
      });
      const erase = (recursive: boolean) => transaction(true, async store => {
        if (path === "/") throw error("InvalidModificationError");
        await read(store, path);
        if (dir && !recursive && await request(store.index("parent").count(path))) throw error("InvalidModificationError");
        if (recursive) {
          for (const key of await request(store.getAllKeys())) {
            if (typeof key === "string" && key.startsWith(path + "/")) store.delete(key);
          }
        }
        await request(store.delete(path));
      });
      const transfer = (parent: any, newName: string | null, move: boolean) => transaction(true, async store => {
        if (dir || parent?.filesystem !== filesystem || !parent.isDirectory || newName?.includes("/")) throw error("InvalidModificationError");
        const destination = absolute(parent.fullPath, newName || label);
        if (destination === path) throw error("InvalidModificationError");
        const parentPath = parentOf(destination);
        if ((await read(store, parentPath)).data) throw error("TypeMismatchError");
        const old = await request(store.get(destination));
        if (old && !old.data) throw error("TypeMismatchError");
        const copied = { ...await read(store, path), path: destination, parent: parentPath };
        await request(store.put(copied));
        if (move) await request(store.delete(path));
        return entry(copied);
      });
      const shared = {
        name: label, fullPath: path, isDirectory: dir, isFile: !dir, filesystem,
        getParent: (ok: Callback, fail?: Failure) => callbacks(transaction(false, async store => entry(await read(store, parentOf(path)))), ok, fail),
        getMetadata: (ok: Callback, fail?: Failure) => callbacks(refresh().then(row => ({
          modificationTime: new Date(row.changed), size: row.data?.size ?? 0,
        })), ok, fail),
        remove: (ok?: Callback, fail?: Failure) => callbacks(erase(false), ok, fail),
        moveTo: (parent: any, newName: string, ok: Callback, fail?: Failure) => callbacks(transfer(parent, newName, true), ok, fail),
        copyTo: (parent: any, newName: string, ok: Callback, fail?: Failure) => callbacks(transfer(parent, newName, false), ok, fail),
        toURL: () => prefix + name + path.split("/").map(encodeURIComponent).join("/"),
      };
      if (dir) return {
        ...shared,
        getFile: (value: string, options: Options, ok: Callback, fail?: Failure) => callbacks(child(value, options, false), ok, fail),
        getDirectory: (value: string, options: Options, ok: Callback, fail?: Failure) => callbacks(child(value, options, true), ok, fail),
        removeRecursively: (ok?: Callback, fail?: Failure) => callbacks(erase(true), ok, fail),
        createReader() {
          let remaining: any[] | undefined;
          return { readEntries(ok: Callback, fail?: Failure) {
            callbacks(transaction(false, async store => {
              remaining ??= (await request(store.index("parent").getAll(path))).map(entry);
              return remaining.splice(0, 100);
            }), ok, fail);
          } };
        },
      };
      const writer = () => {
        const target: any = new EventTarget();
        const signal = (type: string) => {
          const event = new ProgressEvent(type);
          target.dispatchEvent(event);
          target["on" + type]?.(event);
        };
        const write = (value: Blob | number) => {
          if (target.readyState === 1) throw error("InvalidStateError");
          if (typeof value === "number" && (!Number.isSafeInteger(value) || value < 0 || value > 256 * 1024 * 1024)) throw error("QuotaExceededError");
          const position = target.position;
          target.readyState = 1;
          target.error = null;
          signal("writestart");
          void transaction(true, async store => {
            const row = await read(store, path);
            if (!row.data) throw error("TypeMismatchError");
            const old = row.data;
            const data = typeof value === "number" ? new Blob([old.slice(0, value), new Uint8Array(Math.max(0, value - old.size))], { type: old.type })
              : new Blob([old.slice(0, position), value, old.slice(position + value.size)], { type: value.type || old.type });
            const updated = { ...row, changed: Date.now(), data };
            await request(store.put(updated));
            return updated;
          }).then(updated => {
            item = updated;
            target.length = updated.data.size;
            target.position = typeof value === "number" ? Math.min(value, position) : position + value.size;
            target.readyState = 2;
            signal("write");
          }, reason => {
            target.error = reason;
            target.readyState = 2;
            signal("error");
          }).finally(() => signal("writeend"));
        };
        return Object.assign(target, {
          INIT: 0, WRITING: 1, DONE: 2, readyState: 0, position: 0, length: item.data!.size, error: null,
          seek(offset: number) {
            if (target.readyState === 1) throw error("InvalidStateError");
            target.position = Math.min(target.length, Math.max(0, offset < 0 ? target.length + offset : offset));
          },
          write, truncate: write,
        });
      };
      return { ...shared,
        createWriter: (ok: Callback, fail?: Failure) => callbacks(refresh().then(writer), ok, fail),
        file: (ok: Callback, fail?: Failure) => callbacks(refresh().then(row =>
          new File([row.data!], label, { type: row.data!.type, lastModified: row.changed })), ok, fail),
      };
    }
    filesystem.root = await transaction(false, async store => entry(await read(store, "/")));
    return filesystem;
  }
  const access = (type: number, bytes: number, ok: Callback, fail?: Failure) => {
    const fallback = (reason: any) => {
      if (reason?.name !== "SecurityError" || (type !== 0 && type !== 1)) return fail?.(reason);
      if (!filesystems.has(type)) filesystems.set(type, create(type).catch(error => { filesystems.delete(type); throw error; }));
      callbacks(filesystems.get(type)!, ok, fail);
    };
    if (filesystems.has(type)) return callbacks(filesystems.get(type)!, ok, fail);
    try { native.call(scope, type, bytes, ok, fallback); } catch (reason) { fallback(reason); }
  };
  scope.webkitRequestFileSystem = access;
  if (scope.requestFileSystem) scope.requestFileSystem = access;

  // A file URL must survive closing its creator (often a popup). Only resolve
  // URLs under this exact extension's own temporary or persistent root.
  const local = (url: unknown): url is string => typeof url === "string" && url.startsWith(prefix) &&
    /^(persistent|temporary)\//.test(url.slice(prefix.length));
  const resolveEntry = async (url: string) => {
    const rest = url.slice(prefix.length);
    const type = rest.startsWith("persistent/") ? 1 : 0;
    const path = decodeURIComponent(rest.slice(rest.indexOf("/")).split(/[?#]/, 1)[0]!);
    const area = await new Promise<any>((ok, fail) => access(type, 0, ok, fail));
    if (!filesystems.has(type)) throw error("NotSupportedError");
    const lookup = (method: string) => new Promise<any>((ok, fail) => area.root[method](path, {}, ok, fail));
    return lookup("getFile").catch(e => {
      if (e?.name !== "TypeMismatchError") throw e;
      return lookup("getDirectory");
    });
  };
  const readFile = async (url: string) => {
    const entry = await resolveEntry(url);
    return new Promise<File>((ok, fail) => entry.file(ok, fail));
  };
  const nativeResolve = scope.webkitResolveLocalFileSystemURL;
  scope.webkitResolveLocalFileSystemURL = (url: string, ok: Callback, fail?: Failure) => {
    if (!local(url)) return nativeResolve?.call(scope, url, ok, fail);
    callbacks(resolveEntry(url), ok, reason => {
      if (nativeResolve) nativeResolve.call(scope, url, ok, fail);
      else fail?.(reason);
    });
  };
  const nativeFetch = scope.fetch;
  scope.fetch = (input: any, options?: RequestInit) => {
    const url = typeof input === "string" ? input : input?.url ?? input?.href;
    if (!local(url) || (options?.method ?? input?.method ?? "GET") !== "GET") return nativeFetch.call(scope, input, options);
    return readFile(url).then(file => new Response(file), () => nativeFetch.call(scope, input, options));
  };
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  if (!src?.configurable || !src.set || !src.get) return;
  const pending = new WeakMap<HTMLImageElement, object>();
  Object.defineProperty(HTMLImageElement.prototype, "src", {
    ...src,
    set(this: HTMLImageElement, url: string) {
      if (!local(url)) { pending.delete(this); src.set!.call(this, url); return; }
      const request = {};
      pending.set(this, request);
      void readFile(url).then(file => {
        if (pending.get(this) !== request) return;
        const blob = URL.createObjectURL(file);
        const dispose = () => {
          this.removeEventListener("load", dispose);
          this.removeEventListener("error", dispose);
          URL.revokeObjectURL(blob);
        };
        this.addEventListener("load", dispose);
        this.addEventListener("error", dispose);
        src.set!.call(this, blob);
      }, () => { if (pending.get(this) === request) src.set!.call(this, url); });
    },
  });
}
