import { contextBridge, ipcRenderer, webFrame } from "electron";

// This initializer is serialized into a separate isolated world. Only the
// extension's temporary scripts share its globals. The site gets no bindings.
function initializeWorld(id: string, manifest: any) {
  const scope = globalThis as any;
  const invoke = scope.__extensionRequest;
  const chrome = scope.chrome ??= {};
  const listeners = new Set<(...args: any[]) => any>();
  const result = (promise: Promise<any>, callback: any) => {
    if (typeof callback !== "function") return promise;
    promise.then(callback, error => {
      chrome.runtime.lastError = { message: String(error.message) };
      try { callback(); } finally { delete chrome.runtime.lastError; }
    });
  };
  chrome.runtime = {
    id, getManifest: () => structuredClone(manifest),
    getURL: (file: string = "") => new URL(file.replace(/^\/+/, ""), "chrome-extension://" + id + "/").href,
    sendMessage(...args: any[]) {
      const callback = typeof args.at(-1) === "function" ? args.pop() : undefined;
      if (args[0] === id && args.length > 1) args.shift();
      return result(invoke("runtime.sendMessage", [args[0]]), callback);
    },
    onMessage: {
      addListener: (listener: (...args: any[]) => any) => { listeners.add(listener); },
      removeListener: (listener: (...args: any[]) => any) => { listeners.delete(listener); },
      hasListener: (listener: (...args: any[]) => any) => listeners.has(listener),
      hasListeners: () => listeners.size > 0,
    },
  };
  chrome.extension = { inIncognitoContext: false };
  if (manifest.permissions?.includes("storage")) {
    const sync: Record<string, unknown> = {};
    for (const method of ["get", "getKeys", "getBytesInUse", "set", "remove", "clear"]) {
      sync[method] = (...args: any[]) => {
        const callback = typeof args.at(-1) === "function" ? args.pop() : undefined;
        return result(invoke("storage.sync." + method, args), callback);
      };
    }
    chrome.storage = { sync };
  }
  scope.browser ??= chrome;
  scope.__extensionMessage = (data: unknown) => new Promise((resolve, reject) => {
    if (!listeners.size) return reject(new Error("Could not establish connection. Receiving end does not exist."));
    let async = false;
    for (const listener of listeners) {
      try {
        const response = listener(data, { id }, resolve);
        if (response === true) async = true;
        else if (response?.then) { async = true; response.then(resolve, reject); }
      } catch (error) { reject(error); }
    }
    if (!async) resolve(undefined);
  });
}

/** Only main-process requests can initialize an isolated extension world.
 * The check and execution share this document's own frame, so navigation
 * discards both the listener and any in-flight guest capabilities. */
export function listenForTemporaryScripts() {
  const initialized = new Set<number>();
  const styles = new Map<string, string>();
  ipcRenderer.on("breadboard:extension-script", async (_event, task) => {
    const { world, key, id, manifest, method, requestId, url } = task;
    if (url !== location.href || !Number.isInteger(world) || world < 10_000 || world >= 1_000_000) return;
    const invoke = async (operation: string, args: any[]) => {
      const response = await ipcRenderer.invoke("breadboard:extension-content", key, operation, args);
      if (response.error) throw new Error(response.error);
      return response.value;
    };
    const complete = (reply: unknown) => invoke("complete", [requestId, reply]).catch(() => undefined);
    try {
      let value;
      if (method === "scripting.insertCSS" || method === "scripting.removeCSS") {
        for (const { code } of task.sources) {
          const index = JSON.stringify([world, task.user, code]);
          const old = styles.get(index);
          if (old) { webFrame.removeInsertedCSS(old); styles.delete(index); }
          if (method === "scripting.insertCSS") styles.set(index, webFrame.insertCSS(code, { cssOrigin: task.user ? "user" : "author" }));
        }
      } else if (method === "tabs.sendMessage") {
        if (!initialized.has(world)) throw new Error("Receiving end does not exist.");
        value = await webFrame.executeJavaScriptInIsolatedWorld(world, [
          { code: "globalThis.__extensionMessage(" + JSON.stringify(task.message) + ")" },
        ]);
      } else if (method === "scripting.executeScript") {
        const activation = Boolean(task.activationFrame && task.activationFrame === webFrame.frameToken);
        if (task.main) {
          for (const [index, { code }] of task.sources.entries()) value = await webFrame.executeJavaScript(code, activation && index === 0);
        } else {
          if (!initialized.has(world)) {
            contextBridge.exposeInIsolatedWorld(world, "__extensionRequest", invoke);
            const code = "(" + initializeWorld.toString() + ")(" + JSON.stringify(id) + "," + JSON.stringify(manifest) + ")";
            await webFrame.executeJavaScriptInIsolatedWorld(world, [{ code }]);
            initialized.add(world);
          }
          value = await webFrame.executeJavaScriptInIsolatedWorld(world, task.sources, activation);
        }
      }
      await complete({ value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)) });
    } catch (error) { await complete({ error: error instanceof Error ? error.message : String(error) }); }
  });
}
