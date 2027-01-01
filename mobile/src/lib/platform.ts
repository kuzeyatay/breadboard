import { Platform, Share } from "react-native";
import { writeParts, type RangedDownload } from "./download";
import * as SecureStore from "expo-secure-store";
import Constants from "expo-constants";
import * as Linking from "expo-linking";
import * as Crypto from "expo-crypto";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import * as Sharing from "expo-sharing";
import * as Clipboard from "expo-clipboard";
import { Directory, File, FileMode, Paths } from "expo-file-system";
import { fetch as expoFetch } from "expo/fetch";
import { gcm } from "@noble/ciphers/aes.js";
import { bytesToHex, hexToBytes } from "@noble/ciphers/utils.js";
import type { Connection, FerryFile, Upload } from "../types";
import type { PlaybackSource } from "../components/MediaProps";
import { permitsNativeTransport } from "../features/connection/pairing";

export const transport:typeof fetch=(resource,init)=>{
  const url=new URL(typeof resource==="string"?resource:resource instanceof URL?resource.href:resource.url);
  if(!permitsNativeTransport(url,init))throw new Error("Choose an encrypted connection.");
  return (expoFetch as unknown as typeof fetch)(resource,init);
};
export const identity = Platform.OS === "ios" ? (Platform.isPad ? "iPad" : "iPhone") : "Android";
export const browserOrigin: string | undefined = undefined;
export const uuid = () => Crypto.randomUUID();
export const launchId = (raw: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, raw);
const config = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
// The temporary sample host uses separate storage even when both projects
// were opened with the same Expo Go installation.
const prefix = Constants.expoConfig?.extra?.breadboardSample === true ? "sample." : "";
const key = prefix + "breadboard.mobile.session";
const privateFiles = () => new Directory(Paths.document, prefix + "reading-list");
const exportFolder = () => new Directory(Paths.cache, prefix + "breadboard-exports");

export async function loadPreference(name: "appearance" | "intelligence" | "search") {
  return SecureStore.getItemAsync(key + "." + name);
}
export async function savePreference(name: "appearance" | "intelligence" | "search", value: string) {
  await SecureStore.setItemAsync(key + "." + name, value, config);
}
export async function loadConnection(): Promise<Connection | null> {
  const saved = await SecureStore.getItemAsync(key);
  return saved ? JSON.parse(saved) : null;
}
function clearExports() {
  const folder = exportFolder();
  if (folder.exists) folder.delete();
}
export async function saveConnection(value: Connection | null) {
  await SecureStore.deleteItemAsync(key);
  await SecureStore.deleteItemAsync(key + ".offline");
  await SecureStore.deleteItemAsync(key + ".intelligence");
  const folder = privateFiles();
  if (folder.exists) folder.delete();
  clearExports();
  if (value) await SecureStore.setItemAsync(key, JSON.stringify(value), config);
}
/** The computer moved: keep everything saved on this phone and note only the new address. */
export async function moveConnection(value: Connection) {
  if ((await loadConnection())?.device.id === value.device.id) await SecureStore.setItemAsync(key, JSON.stringify(value), config);
}
const openLink = (url: string) => /^breadboard-mobile:\/\/open\?ref=([a-f0-9-]{36})$/.exec(url)?.[1];
/** A tap on an alert in the notification app returns here with its reference. */
export function watchAlerts(open: (ref: string) => void) {
  let last = "";
  const take = (url: string | null) => {
    const ref = url && openLink(url);
    if (ref && ref !== last) { last = ref; open(ref); }
  };
  void Linking.getInitialURL().then(take).catch(() => {});
  const handle = Linking.addEventListener("url", ({ url }) => take(url));
  return () => handle.remove();
}
export function openExternal(url: string) { return Linking.openURL(url); }
export async function initialLink() {
  clearExports();
  const link = await Linking.getInitialURL();
  return link && pairingLink(link) ? link : null;
}
const pairingLink = (url: string) => url.startsWith("breadboard-mobile://pair?") ||
  (/^exps?:\/\//.test(url) && /\/--\/pair(?:\?__expo_disable_fab=1)?#link=/.test(url));
export function watchLinks(receive: (url: string) => void) {
  const handle = Linking.addEventListener("url", ({ url }) => {
    if (pairingLink(url)) receive(url);
  });
  return () => handle.remove();
}
export function paste() { return Clipboard.getStringAsync(); }
export async function copy(value: string) { await Clipboard.setStringAsync(value); }
export async function pickFerry(media: boolean): Promise<FerryFile[]> {
  const selection = media ? await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images", "videos"], allowsMultipleSelection: true, orderedSelection: true,
    selectionLimit: 32, quality: 1, preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
  }) : await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true, multiple: true });
  if (selection.canceled) return [];
  return selection.assets.map(asset => {
    const file = new File(asset.uri);
    const name = ("name" in asset ? asset.name : asset.fileName) || file.name;
    return {
      name, size: file.size,
      async read(offset: number, length: number) {
        if (!length) return new Uint8Array();
        const handle = file.open(FileMode.ReadOnly);
        try { handle.offset = offset; return await handle.readBytes(length); }
        finally { handle.close(); }
      },
      release() {
        // Never delete the original asset or an arbitrary picker URI.
        const cache = Paths.cache.uri.replace(/\/?$/, "/");
        if (["DocumentPicker/", "ImagePicker/"].some(dir => file.uri.startsWith(cache + dir)) && file.exists) file.delete();
      },
    };
  });
}
export async function pick(): Promise<Upload | null> {
  const selection = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
  if (selection.canceled) return null;
  const asset = selection.assets[0];
  const file = new File(asset.uri);
  try {
    if (file.size > 128 * 1024 * 1024) throw new Error("Choose a file under 128 MB.");
    return { name: asset.name, size: file.size, bytes: await file.bytes() };
  } finally {
    // Only remove the copy created by our document picker.
    if (file.uri.startsWith(Paths.cache.uri.replace(/\/?$/, "/") + "DocumentPicker/") && file.exists) file.delete();
  }
}
async function shareFile(name: string, mime: string, prepare: (target: File) => Promise<void>) {
  if (!(await Sharing.isAvailableAsync())) throw new Error("File sharing is unavailable on this device.");
  const folder = new Directory(exportFolder(), uuid());
  folder.create({ intermediates: true });
  const safe = name.replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+/, "") || "file";
  const file = new File(folder, safe);
  const clear = () => { try { if (folder.exists) folder.delete(); } catch { /* Swept at startup. */ } };
  try {
    await prepare(file);
    await Sharing.shareAsync(file.uri, { mimeType: mime.split(";")[0], dialogTitle: name });
    // On Android the chooser returns before the recipient finishes reading.
    setTimeout(clear, 10 * 60_000);
  } catch (error) {
    clear();
    throw error;
  }
}
export function exportBytes(bytes: Uint8Array, name: string, mime: string) {
  return shareFile(name, mime, file => file.write(bytes));
}
export async function exportParts(job:RangedDownload) {
  if(Paths.availableDiskSpace<job.size+16*1024*1024)throw new Error("Free up some space on your phone to save this file.");
  return shareFile(job.name,job.mime,async target=>{
    target.create();
    const handle=target.open(FileMode.WriteOnly);
    try {await writeParts(job,data=>handle.writeBytes(data));}
    finally {handle.close();}
  });
}
export function exportOriginal(source: PlaybackSource, name: string, mime: string, signal: AbortSignal,
  progress: (written: number, total: number) => void) {
  return shareFile(name, mime, async target => {
    try {
      await File.downloadFileAsync(source.uri, target, { headers: source.headers, signal,
        onProgress: value => progress(value.bytesWritten, value.totalBytes) });
      if (signal.aborted) throw new Error();
    } catch {
      throw new Error("Couldn’t download the original. Check your connection and free space on your device.");
    }
  });
}
export function shareText(message: string) { return Share.share({ message }); }

// The system player needs a local URL for an offline recording. The file is
// removed on dismissal and the cache is swept at startup and disconnect.
export async function temporaryPlayback(name: string, bytes: Uint8Array) {
  const folder = exportFolder();
  folder.create({ idempotent: true });
  const suffix = name.match(/\.[a-z0-9]{2,5}$/i)?.[0] ?? ".bin";
  const file = new File(folder, uuid() + suffix);
  try{await file.write(bytes);}
  catch(error){if(file.exists)file.delete();throw error;}
  return file;
}

// Explicit fallback for devices unable to stream a recording. The file is
// private to the app and never enters the share sheet or photo library.
export async function playbackCopy(job:RangedDownload) {
  if(Paths.availableDiskSpace<job.size+32*1024*1024)throw Error("Free up some space to play a local copy.");
  const folder=exportFolder();
  folder.create({idempotent:true});
  const suffix=job.name.match(/\.[a-z0-9]{2,5}$/i)?.[0] ?? ".bin";
  const file=new File(folder,uuid()+suffix);
  try{
    file.create();
    const handle=file.open(FileMode.WriteOnly);
    try{await writeParts(job,data=>handle.writeBytes(data));}
    finally{handle.close();}
    return {uri:file.uri,remove:()=>{if(file.exists)file.delete();}};
  }catch(error){
    if(file.exists)file.delete();
    throw error;
  }
}

// Each object is authenticated with its logical name. The device-only key is
// deleted on disconnect even if a filesystem backup still has the ciphertext.
async function cipherKey() {
  const existing = await SecureStore.getItemAsync(key + ".offline");
  if (existing) return hexToBytes(existing);
  const next = await Crypto.getRandomBytesAsync(32);
  await SecureStore.setItemAsync(key + ".offline", bytesToHex(next), config);
  return next;
}
export async function writePrivate(id: string, data: Uint8Array | null) {
  const directory = privateFiles();
  directory.create({ idempotent: true });
  const file = new File(directory, id);
  if (!data) { if (file.exists) file.delete(); return; }
  const nonce = await Crypto.getRandomBytesAsync(12);
  const bytes = gcm(await cipherKey(), nonce, new TextEncoder().encode(id)).encrypt(data);
  const result = new Uint8Array(bytes.length + 12);
  result.set(nonce);
  result.set(bytes, 12);
  await file.write(result);
}
export async function readPrivate(id: string) {
  const file = new File(privateFiles(), id);
  if (!file.exists) return null;
  const data = await file.bytes();
  return gcm(await cipherKey(), data.subarray(0, 12), new TextEncoder().encode(id)).decrypt(data.subarray(12));
}
