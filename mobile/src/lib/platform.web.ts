import type { Connection, FerryFile, Upload } from "../types";
import type { PlaybackSource } from "../components/MediaProps";
import { writeParts, type RangedDownload } from "./download";
import { takeInstall } from "../features/connection/install-handoff.web";
export const transport = window.fetch.bind(window);
export const browserOrigin = location.origin;
export const installedWebApp = matchMedia("(display-mode: standalone)").matches ||
  Boolean((navigator as Navigator & {standalone?:boolean}).standalone);
export const identity = /iphone/i.test(navigator.userAgent) ? (installedWebApp ? "iPhone" : "iPhone browser") :
  /android/i.test(navigator.userAgent) ? "Android browser" : "Web browser";
export const uuid = () => crypto.randomUUID();
// initialLink consumes the fragment once. A browser reload never replays it.
export const launchId = async (_raw: string): Promise<string | undefined> => undefined;

const key = "breadboard.mobile";
const relay = location.hostname.endsWith(".trycloudflare.com");
const connectionStore = !installedWebApp && (location.hostname === "127.0.0.1" || relay) ? sessionStorage : localStorage;
// Only a deliberately installed app remembers the relay connection between
// launches. Use the same non-extractable IndexedDB key as the document vault.
const savedPair = "phone-pairing-v1";

export async function loadPreference(name: "appearance" | "intelligence" | "search") {
  return connectionStore.getItem(key + "." + name);
}
export async function savePreference(name: "appearance" | "intelligence" | "search", value: string) {
  connectionStore.setItem(key + "." + name, value);
}
export async function loadConnection(): Promise<Connection | null> {
  if (installedWebApp) {
    const bytes=await readPrivate(savedPair);
    if(!bytes)return null;
    const pair=JSON.parse(new TextDecoder().decode(bytes));
    return pair.host === browserOrigin ? pair : null;
  }
  const saved = connectionStore.getItem(key);
  return saved ? { ...JSON.parse(saved), host: browserOrigin } : null;
}
export async function saveConnection(value: Connection | null) {
  connectionStore.removeItem(key);
  connectionStore.removeItem(key + '.intelligence');
  connectionStore.removeItem(key + '.offline');
  sessionKey = undefined;
  await inStore("readwrite", store => store.clear());
  if (value && installedWebApp) await writePrivate(savedPair,new TextEncoder().encode(JSON.stringify(value)));
  else if (value) connectionStore.setItem(key, JSON.stringify(value));
}
// A browser client lives at the computer's address, so it cannot follow a move.
export async function moveConnection(_value: Connection) {}
export function watchAlerts(_open: (ref: string) => void) { return () => {}; }
export function openExternal(url: string) { window.open(url, "_blank", "noopener"); return Promise.resolve(); }
export async function initialLink() {
  if (!/^#(?:token|link)=/.test(location.hash)) return installedWebApp ? takeInstall() : null;
  const url = location.href;
  history.replaceState(null, "", location.pathname);
  return url;
}
export function watchLinks(receive: (link: string) => void) {
  const changed = () => { void initialLink().then(link => { if (link) receive(link); }); };
  window.addEventListener("hashchange", changed);
  // A new pairing fragment can arrive while the prior session's private
  // storage is being cleared and the listener is suspended.
  if (/^#(?:token|link)=/.test(location.hash)) changed();
  return () => window.removeEventListener("hashchange", changed);
}
export function paste() { return navigator.clipboard.readText(); }
export function copy(value: string) { return navigator.clipboard.writeText(value); }
export function pickFerry(media: boolean): Promise<FerryFile[]> {
  return new Promise(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    if (media) input.accept = "image/*,video/*";
    input.addEventListener("cancel", () => resolve([]), { once: true });
    input.addEventListener("change", () => resolve(Array.from(input.files ?? [], file => ({
      name: file.name, size: file.size, release() {},
      async read(offset, length) { return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()); },
    }))), { once: true });
    input.click();
  });
}
export function pick() {
  return new Promise<Upload | null>((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.addEventListener("cancel", () => resolve(null), { once: true });
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      if (file.size > 128 * 1024 * 1024) return reject(new Error("Choose a file under 128 MB."));
      void file.arrayBuffer().then(buffer => resolve({ name: file.name, size: file.size, bytes: new Uint8Array(buffer) }), reject);
    }, { once: true });
    input.click();
  });
}
export async function playbackCopy(_job:RangedDownload):Promise<{uri:string;remove:()=>void}> {
  throw Error("Open the original in your browser.");
}
export async function exportParts(job:RangedDownload) {
  const picker=window as Window & {showSaveFilePicker?:(opts:{suggestedName:string})=>Promise<FileSystemFileHandle>};
  if(job.size>32*1024*1024 && picker.showSaveFilePicker){
    let target:FileSystemFileHandle;
    try{target=await picker.showSaveFilePicker({suggestedName:job.name.replace(/[\\/]/g,"_")});}
    catch(error){if((error as Error)?.name==="AbortError")return;throw error;}
    const stream=await target.createWritable();
    try{
      await writeParts(job,part=>stream.write(part as Uint8Array<ArrayBuffer>));
      await stream.close();
    }catch(error){await stream.abort().catch(()=>{});throw error;}
    return;
  }
  if(job.size>128*1024*1024)throw new Error("Use the phone app to save a file this large.");
  const parts:BlobPart[]=[];
  await writeParts(job,async part=>{parts.push(part as BlobPart);});
  downloadBlob(new Blob(parts,{type:job.mime}),job.name);
}
export async function exportBytes(bytes: Uint8Array, name: string, mime: string) {
  downloadBlob(new Blob([bytes as BlobPart], { type: mime }),name);
}
function downloadBlob(blob:Blob,name:string){
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
export async function exportOriginal(source: PlaybackSource, name: string, _mime: string, signal: AbortSignal,
  _progress: (written: number, total: number) => void) {
  if (signal.aborted) return;
  const url = new URL(source.uri);
  if (url.origin !== browserOrigin || source.headers) throw new Error("Open the original from your paired computer.");
  // Let the browser stream the attachment directly to its downloads folder.
  const anchor = document.createElement("a");
  anchor.href = url.href;
  anchor.download = name;
  anchor.click();
}
export function shareText(message: string) { return navigator.share?.({ text: message }) ?? copy(message); }

function inStore<T>(mode: IDBTransactionMode, task: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("breadboard-library", 1);
    open.onupgradeneeded = () => { open.result.createObjectStore("documents"); };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction("documents", mode);
      const action = task(transaction.objectStore("documents"));
      transaction.oncomplete = () => { db.close(); resolve(action.result); };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  });
}
let sessionKey: Promise<CryptoKey> | undefined;
async function offlineKey(): Promise<CryptoKey> {
  if (relay && !installedWebApp) {
    const name = key + ".offline";
    const existing = sessionStorage.getItem(name);
    const bytes = existing ? Uint8Array.from(JSON.parse(existing)) : crypto.getRandomValues(new Uint8Array(32));
    if (!existing) sessionStorage.setItem(name, JSON.stringify(Array.from(bytes)));
    return sessionKey ??= crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  const saved = await inStore("readonly", store => store.get("key"));
  if (saved) return saved;
  const created = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await inStore("readwrite", store => store.put(created, "key"));
  return created;
}
export async function writePrivate(id: string, data: Uint8Array | null) {
  if (!data) { await inStore("readwrite", store => store.delete(id)); return; }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) },
    await offlineKey(), data as BufferSource);
  await inStore("readwrite", store => store.put({ bytes, iv }, id));
}
export async function readPrivate(id: string) {
  const item = await inStore("readonly", store => store.get(id));
  if (!item) return null;
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: item.iv,
    additionalData: new TextEncoder().encode(id) }, await offlineKey(), item.bytes));
}
