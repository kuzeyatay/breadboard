import { contextBridge, ipcRenderer } from "electron";
import { browserApis, type BrowserApi } from "../shared/extension-api";
import { listenForTemporaryScripts } from "./extension-script-world";
import { installExtensionFilesystem } from "./extension-filesystem";

type Arguments = unknown[];
type Listener = (...args: any[]) => unknown;
type Invoke = (method: string, args: Arguments) => Promise<unknown>;
type Dispatch = (name: string, args: Arguments, token?: string) => void;

// Electron serializes this function into the extension world before the first
// script, including module workers. Keep all its dependencies inside it.
function installExtensionApis(apis: Record<string, BrowserApi>, invoke: Invoke, receive: (dispatch: Dispatch) => void) {
  const chrome = (globalThis as any).chrome;
  if (!chrome?.runtime?.id || chrome.runtime.id !== location.hostname) return;
  const manifest = chrome.runtime.getManifest();
  const permissions = new Set<string>(manifest.permissions ?? []);
  const browser = (globalThis as any).browser;
  const mirror = (key: string) => {
    if (browser && browser !== chrome && browser.runtime?.id === chrome.runtime.id && browser[key] !== chrome[key]) browser[key] = chrome[key];
  };
  const events = new Map<string, Map<Listener, any>>();
  const menuHandlers = new Map<string | number, Listener>();

  function callbackResult(promise: Promise<unknown>, callback?: Listener) {
    if (!callback) return promise;
    promise.then(result => callback(result), error => {
      const descriptor = Object.getOwnPropertyDescriptor(chrome.runtime, "lastError");
      const message = String(error?.message ?? error);
      if (descriptor?.configurable !== false) Object.defineProperty(chrome.runtime, "lastError", { configurable: true, value: { message } });
      try { callback(); }
      finally {
        if (descriptor) Object.defineProperty(chrome.runtime, "lastError", descriptor);
        else delete chrome.runtime.lastError;
      }
    });
  }

  function method(name: string) {
    return (...args: Arguments) => {
      const callback = typeof args.at(-1) === "function" ? args.pop() as Listener : undefined;
      return callbackResult(invoke(name, args), callback);
    };
  }

  function event(name: string) {
    const listeners = new Map<Listener, any>();
    events.set(name, listeners);
    return {
      addListener(listener: Listener, filter?: unknown) {
        if (typeof listener !== "function") throw new TypeError("Expected an event listener.");
        if (!listeners.size) void invoke("listen", [name, true]).catch(console.warn);
        listeners.set(listener, filter);
      },
      removeListener(listener: Listener) {
        if (listeners.delete(listener) && !listeners.size) void invoke("listen", [name, false]).catch(console.warn);
      },
      hasListener: (listener: Listener) => listeners.has(listener),
      hasListeners: () => listeners.size > 0,
    };
  }

  function matches(filter: any, input: string): boolean {
    if (!filter?.url) return true;
    const url = new URL(input);
    return filter.url.some((test: Record<string, any>) => {
      if (test.schemes && !test.schemes.includes(url.protocol.slice(0, -1))) return false;
      const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
      if (test.ports && !test.ports.some((p: any) => Array.isArray(p) ? port >= p[0] && port <= p[1] : p === port)) return false;
      for (const [prefix, value] of Object.entries({ host: url.hostname, path: url.pathname, query: url.search.slice(1), url: input })) {
        if (prefix + "Equals" in test && value !== test[prefix + "Equals"]) return false;
        if (prefix + "Prefix" in test && !value.startsWith(test[prefix + "Prefix"])) return false;
        if (prefix + "Suffix" in test && !value.endsWith(test[prefix + "Suffix"])) return false;
        if (prefix + "Contains" in test && !value.includes(test[prefix + "Contains"])) return false;
      }
      if (test.urlMatches && !new RegExp(test.urlMatches).test(input)) return false;
      if (test.originAndPathMatches && !new RegExp(test.originAndPathMatches).test(url.origin + url.pathname)) return false;
      return true;
    });
  }

  function dispatch(name: string, args: Arguments) {
    const data = args[0] as any;
    for (const [listener, filter] of events.get(name) ?? []) {
      try {
        if (name.startsWith("webNavigation.") && !matches(filter, data.url)) continue;
        listener(...args);
      } catch (error) { console.error(error); }
    }
  }

  const incoming = chrome.runtime.onMessage;
  let dispatchingGesture: string | undefined;
  const addMessage = incoming?.addListener.bind(incoming);
  const removeMessage = incoming?.removeListener.bind(incoming);
  const isGesture = (message: unknown, sender: any) => typeof message === "string" && message.startsWith("breadboard:click:") &&
    sender?.id === chrome.runtime.id && sender.url === chrome.runtime.getURL("manifest.json");
  receive((name, args, token) => {
    if (!token || !incoming) return dispatch(name, args);
    // Chromium carries a user gesture through native sendMessage, unlike
    // IPC. Dispatch synchronously inside its listener, exactly once. If a
    // document cannot be created, deliver the event without activation.
    let fired = false;
    const deliver = () => {
      if (fired) return;
      fired = true;
      clearTimeout(timer);
      removeMessage(activate);
      dispatch(name, args);
    };
    const activate = (message: unknown, sender: any, respond: Listener) => {
      if (message !== token || !isGesture(message, sender)) return;
      dispatchingGesture = token;
      try { deliver(); respond(true); }
      finally { dispatchingGesture = undefined; }
    };
    const timer = setTimeout(deliver, 3000);
    addMessage(activate);
    void invoke("gesture", [token]).then(deliver, deliver);
  });

  function bind(namespace: string, methods: string[], eventNames: string[]) {
    const api = chrome[namespace] ??= {};
    for (const key of methods) api[key] = method(namespace + "." + key);
    for (const key of eventNames) api[key] = event(namespace + "." + key);
    return api;
  }

  function bindMenus() {
    const menus = bind("contextMenus", [], ["onClicked"]);
    menus.ACTION_MENU_TOP_LEVEL_LIMIT = 6;
    let generatedId = 0;
    // Per-item callbacks and onClicked listeners share one subscription.
    // Removing the last listener of either kind must preserve the other.
    const click = (info: any, tab: any) => menuHandlers.get(info.menuItemId)?.(info, tab);
    const setHandler = (id: string | number, handler?: Listener | null) => {
      if (typeof handler === "function") {
        if (!menuHandlers.size) menus.onClicked.addListener(click);
        menuHandlers.set(id, handler);
      } else if (handler === null && menuHandlers.delete(id) && !menuHandlers.size) {
        menus.onClicked.removeListener(click);
      }
    };
    menus.create = (details: any, callback?: Listener) => {
      const { onclick, id = ++generatedId, ...properties } = details;
      const result = invoke("contextMenus.create", [{ ...properties, id }]).then(() => setHandler(id, onclick));
      if (callback) callbackResult(result, callback);
      else void result.catch(console.warn);
      return id;
    };
    menus.update = (id: string | number, changes: any, callback?: Listener) => {
      const { onclick, ...properties } = changes;
      return callbackResult(invoke("contextMenus.update", [id, properties]).then(() => setHandler(id, onclick)), callback);
    };
    menus.remove = (id: string | number, callback?: Listener) => {
      return callbackResult(invoke("contextMenus.remove", [id]).then(() => setHandler(id, null)), callback);
    };
    menus.removeAll = (callback?: Listener) => {
      return callbackResult(invoke("contextMenus.removeAll", []).then(() => {
        menuHandlers.clear();
        menus.onClicked.removeListener(click);
      }), callback);
    };
  }
  const hosted = new Map<string, any>();
  function enable(namespace: string, spec: BrowserApi) {
    if (hosted.has(namespace)) {
      chrome[namespace] = hosted.get(namespace);
    } else {
      if (namespace === "contextMenus") bindMenus();
      else bind(namespace, spec.methods, spec.events);
      if (namespace === "tabs") {
        chrome.tabs.TAB_ID_NONE = -1;
        chrome.tabs.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND = 2;
      } else if (namespace === "windows") {
        chrome.windows.WINDOW_ID_NONE = -1;
        chrome.windows.WINDOW_ID_CURRENT = -2;
      } else if (namespace === "tabGroups") chrome.tabGroups.TAB_GROUP_ID_NONE = -1;
      else if (namespace === "sessions") chrome.sessions.MAX_SESSION_RESULTS = 25;
      else if (namespace === "identity") {
        chrome.identity.getRedirectURL = (path = "") => "https://" + chrome.runtime.id + ".chromiumapp.org/" + String(path).replace(/^\/+/, "");
      }
      hosted.set(namespace, chrome[namespace]);
    }
    mirror(namespace);
  }

  function reconcile(names: string[]) {
    for (const [namespace, spec] of Object.entries(apis)) {
      if (namespace === "runtime" || namespace === "action" || namespace === "storage" || namespace === "scripting") continue;
      if (!spec.permission || names.includes(spec.permission)) {
        if (!hosted.has(namespace) || chrome[namespace] !== hosted.get(namespace)) enable(namespace, spec);
      } else if (hosted.has(namespace) && chrome[namespace] === hosted.get(namespace)) {
        delete chrome[namespace];
        mirror(namespace);
      }
    }
  }

  // Keep the native message transport and Chromium script injector as the
  // first choice. Electron does not learn about toolbar grants made by the
  // host. Only a host-permission failure can take the temporary grant path.
  const nativeSend = chrome.tabs?.sendMessage?.bind(chrome.tabs);
  reconcile([...permissions]);
  if (nativeSend) {
    chrome.tabs.sendMessage = (...args: any[]) => {
      const callback = typeof args.at(-1) === "function" ? args.pop() : undefined;
      return callbackResult(nativeSend(...args).catch((error: Error) => {
        if (!/receiving end does not exist|could not establish connection/i.test(error.message)) throw error;
        return invoke("tabs.sendMessage", args).catch(() => { throw error; });
      }), callback);
    };
  }
  if (chrome.scripting && permissions.has("scripting") &&
      (permissions.has("activeTab") || manifest.optional_host_permissions?.length)) {
    for (const name of ["executeScript", "insertCSS", "removeCSS"]) {
      const native = chrome.scripting[name]?.bind(chrome.scripting);
      if (!native) continue;
      chrome.scripting[name] = (details: any, callback?: Listener) => {
        const { func, ...data } = details;
        const gesture = dispatchingGesture;
        const source = typeof func === "function" ? Function.prototype.toString.call(func) : undefined;
        return callbackResult(native(details).catch((error: Error) => {
          if (!/cannot access contents|cannot access a chrome|host permission|permission to access/i.test(error.message)) throw error;
          return invoke("scripting." + name, [{ ...data, source }, gesture]);
        }), callback);
      };
    }
    mirror("scripting");
  }
  if (permissions.has("scripting") && chrome.scripting?.unregisterContentScripts && chrome.scripting.getRegisteredContentScripts) {
    // Electron unloads dynamic scripts when an extension is reloaded. A
    // startup cleanup can race that removal. Only treat an already empty
    // selection as complete. Mixed, malformed and other failures still reject.
    const unregister = chrome.scripting.unregisterContentScripts.bind(chrome.scripting);
    const registered = chrome.scripting.getRegisteredContentScripts.bind(chrome.scripting);
    chrome.scripting.unregisterContentScripts = (filter?: any, callback?: Listener) => {
      if (!Array.isArray(filter?.ids) || !filter.ids.length) {
        if (typeof filter === "function") return unregister(filter);
        return callback ? unregister(filter, callback) : unregister(filter);
      }
      const ids = [...filter.ids];
      return callbackResult(unregister(filter).catch(async (error: Error) => {
        if (!/^Nonexistent script ID /.test(error.message) || (await registered({ ids })).length) throw error;
      }), callback);
    };
    mirror("scripting");
  }
  if (incoming) {
    const relay = event("runtime.onScriptMessage");
    const wrappers = new Map<Listener, { native: Listener; handle: Listener }>();
    incoming.addListener = (fn: Listener) => {
      if (wrappers.has(fn)) return;
      const native = (message: unknown, sender: any, response: Listener) => {
        if (!isGesture(message, sender)) return fn(message, sender, response);
      };
      addMessage(native);
      const handle = (data: unknown, sender: unknown, request: string) => {
        const answer = (value: unknown) => { void invoke("runtime.answerScript", [request, { value }]).catch(() => {}); };
        const fail = (error: unknown) => { void invoke("runtime.answerScript", [request, { error: String(error) }]).catch(() => {}); };
        try {
          const result = fn(data, sender, answer) as Promise<unknown> | undefined;
          if (typeof result?.then === "function") void result.then(answer, fail);
        } catch (error) { fail(error); }
      };
      wrappers.set(fn, { native, handle });
      relay.addListener(handle);
    };
    incoming.hasListener = (fn: Listener) => wrappers.has(fn);
    incoming.removeListener = (fn: Listener) => {
      const listener = wrappers.get(fn);
      if (!listener) return;
      removeMessage(listener.native);
      relay.removeListener(listener.handle);
      wrappers.delete(fn);
    };
  }
  if (manifest.optional_permissions?.length || manifest.optional_host_permissions?.length) {
    const refresh = async () => {
      const current = await invoke("permissions.getAll", []) as { permissions: string[] };
      reconcile(current.permissions);
      return current;
    };
    chrome.permissions.onAdded.addListener(() => void refresh().catch(console.warn));
    chrome.permissions.onRemoved.addListener(() => void refresh().catch(console.warn));
    chrome.permissions.getAll = (callback?: Listener) => callbackResult(refresh(), callback);
    for (const name of ["request", "remove", "contains"]) {
      chrome.permissions[name] = (details: unknown, callback?: Listener) => callbackResult(
        invoke("permissions." + name, [details]).then(async result => { await refresh(); return result; }), callback);
    }
    void refresh().catch(console.warn);
  }
  const extension = chrome.extension ??= {};
  extension.isAllowedFileSchemeAccess ??= (callback?: Listener) => callbackResult(Promise.resolve(false), callback);
  extension.isAllowedIncognitoAccess ??= (callback?: Listener) => callbackResult(Promise.resolve(false), callback);
  if (permissions.has("storage") && chrome.storage) {
    // This Electron release exposes the namespace but rejects every sync
    // operation. Preserve native implementations on builds that support it.
    const area = chrome.storage.sync;
    const nativeArea = area.getBytesInUse(null).then(() => true, () => false);
    const managed = chrome.storage.managed;
    if (managed?.get) {
      // An unmanaged profile has an empty, read-only managed area. Electron
      // exposes the namespace but rejects reads when it has no policy store.
      const supported = managed.get(null).then(() => true, () => false);
      for (const key of ["get", "getKeys", "getBytesInUse"]) {
        const original = managed[key]?.bind(managed);
        managed[key] = (...args: Arguments) => {
          const callback = typeof args.at(-1) === "function" ? args.pop() as Listener : undefined;
          const defaults = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
          return callbackResult(supported.then((available: boolean) => available && original ? original(...args)
            : key === "getKeys" ? [] : key === "getBytesInUse" ? 0 : defaults), callback);
        };
      }
    }
    for (const key of ["get", "getBytesInUse", "getKeys", "set", "remove", "clear"]) {
      const native = area[key]?.bind(area);
      area[key] = (...args: Arguments) => {
        const callback = typeof args.at(-1) === "function" ? args.pop() as Listener : undefined;
        return callbackResult(nativeArea.then((available: boolean) => available && native
          ? native(...args) : invoke("storage.sync." + key, args)), callback);
      };
    }
    for (const [target, name] of [[chrome.storage, "storage.onChanged"], [area, "storage.onSyncChanged"]]) {
      const local = event(name);
      const original = target.onChanged;
      if (!original) { target.onChanged = local; continue; }
      const add = original.addListener.bind(original);
      const remove = original.removeListener.bind(original);
      original.addListener = (listener: Listener) => { add(listener); local.addListener(listener); };
      original.removeListener = (listener: Listener) => { remove(listener); local.removeListener(listener); };
    }
    if (typeof document === "undefined" && manifest.content_scripts?.length && chrome.runtime.onConnect) {
      // Only a connection from this extension can read its own sync area.
      // This port exposes no tab, browser, or general IPC methods.
      chrome.runtime.onConnect.addListener((port: any) => {
        if (port.name !== "breadboard:content-storage" || port.sender?.id !== chrome.runtime.id) return;
        const send = (data: unknown) => { try { port.postMessage(data); } catch { /* Frame navigated. */ } };
        const changes = (details: unknown) => send({ changes: details });
        area.onChanged.addListener(changes);
        port.onDisconnect.addListener(() => area.onChanged.removeListener(changes));
        port.onMessage.addListener((data: any) => {
          if (!Number.isSafeInteger(data?.id) || !Array.isArray(data.args) ||
              !["get", "getKeys", "getBytesInUse", "set", "remove", "clear"].includes(data.method)) return;
          const { id, method, args } = data;
          void invoke("storage.sync." + method, args).then(
            value => send({ id, value }), error => send({ id, error: String(error.message) }));
        });
      });
    }
  }
  bind("runtime", ["openOptionsPage"], ["onInstalled", "onStartup"]);
  if (chrome.runtime.getContexts) chrome.runtime.getContexts = method("runtime.getBrowserContexts");
  for (const key of ["action", "browserAction", "pageAction"]) {
    if (!chrome[key] && !manifest[key.replace(/A/, "_a")]) continue;
    const api = bind(key, [], ["onClicked", "onUserSettingsChanged"]);
    for (const name of apis.action!.methods) {
      api[name] = method("action." + name);
    }
  }
  // Recent Chromium builds expose both extension namespaces. Some packages
  // prefer browser.* even though Electron only populated part of chrome.*.
  if (browser && browser !== chrome && browser.runtime?.id === chrome.runtime.id) {
    for (const key of ["action", "browserAction", "pageAction", "storage", "extension"]) if (chrome[key]) mirror(key);
    for (const key of ["onInstalled", "onStartup", "onMessage", "openOptionsPage", "getContexts"]) {
      if (chrome.runtime[key]) browser.runtime[key] = chrome.runtime[key];
    }
  }
}

// A service worker's isolated preload world has no location. Check the real
// origin before handing any functions across the bridge. The main process
// independently authenticates the sender and enforces each permission.
if (process.type !== "service-worker" && window === window.top && /^https?:$/.test(location.protocol)) {
  listenForTemporaryScripts();
}
const isExtension = process.type === "service-worker"
  ? contextBridge.executeInMainWorld({ func: () => globalThis.location?.protocol === "chrome-extension:" })
  : location.protocol === "chrome-extension:" && window === window.top;
if (isExtension) {
  if (process.type !== "service-worker") contextBridge.executeInMainWorld({ func: installExtensionFilesystem });
  contextBridge.executeInMainWorld({
    func: installExtensionApis,
    args: [
      browserApis,
      async (method: string, args: Arguments) => {
        const result = await ipcRenderer.invoke("breadboard:extension-api", method, args);
        if (result.error) throw new Error(result.error);
        return result.value;
      },
      (dispatch: Dispatch) => {
        ipcRenderer.on("breadboard:extension-event", (_event, name, args, token) => dispatch(name, args, token));
      },
    ],
  });
}
