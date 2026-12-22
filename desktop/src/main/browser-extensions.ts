import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, createPublicKey, createVerify } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import type { ClientRequest, ClientRequestConstructorOptions } from "electron";
import { atomicWriteFile } from "./runtime-config";
import { renameWithRetrySync } from "./atomic-file";

export const BROWSER_EXTENSIONS_STATE_FILE = "browser-extensions.json";
export const BROWSER_EXTENSIONS_DIRECTORY = "browser-extensions";
const MAX_BROWSER_EXTENSIONS = 64;
export const MAX_EXTENSION_ARCHIVE_BYTES = 100 * 1024 * 1024;
// AdBlock's bundled filter lists expand to over 300 MiB. Allow those packages
// while retaining a finite extraction budget and the separate download limit.
export const MAX_EXTENSION_UNPACKED_BYTES = 512 * 1024 * 1024;
const MAX_EXTENSION_FILES = 20_000;
const EXTENSION_ID_PATTERN = /^[a-p]{32}$/u;
const CHROME_WEB_STORE_HOST = "chromewebstore.google.com";
const CHROME_WEB_STORE_UPDATE_URL = "https://clients2.google.com/service/update2/crx";
export const GOOGLE_PIP_EXTENSION_ID = "hkgfoiooedgoejojocmhlaklaeopbecg";

export type BrowserWebStoreInstallState =
  | "available"
  | "installing"
  | "installed"
  | "failed";

interface BrowserExtensionsState {
  version: 1;
  paths: string[];
}

export function normalizeBrowserExtensionPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique = new Set<string>();
  for (const candidate of value.slice(0, MAX_BROWSER_EXTENSIONS)) {
    if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > 4_096) {
      continue;
    }
    const resolved = path.resolve(candidate);
    if (!path.isAbsolute(resolved)) continue;
    unique.add(resolved);
  }
  return [...unique];
}

export function readBrowserExtensionPaths(configDir: string): string[] {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(configDir, BROWSER_EXTENSIONS_STATE_FILE), "utf8"),
    ) as { paths?: unknown };
    return normalizeBrowserExtensionPaths(parsed.paths);
  } catch {
    return [];
  }
}

export function writeBrowserExtensionPaths(configDir: string, extensionPaths: string[]): void {
  const normalized = normalizeBrowserExtensionPaths(extensionPaths);
  const state: BrowserExtensionsState = { version: 1, paths: normalized };
  atomicWriteFile(
    path.join(configDir, BROWSER_EXTENSIONS_STATE_FILE),
    JSON.stringify(state, null, 2),
  );
}

export function isBrowserExtensionId(value: unknown): value is string {
  return typeof value === "string" && EXTENSION_ID_PATTERN.test(value);
}

/** Copy a small manifest icon across sessions without exposing local file paths. */
export function readBrowserExtensionIcon(extensionPath: string, icons: unknown): string | undefined {
  if (!icons || typeof icons !== "object" || Array.isArray(icons)) return undefined;
  const candidates = Object.entries(icons)
    .filter(([size, file]) => Number(size) > 0 && typeof file === "string")
    .sort(([left], [right]) => {
      const a = Number(left), b = Number(right);
      // Prefer a retina-sized icon, then the largest smaller one.
      return a >= 64 && b >= 64 ? a - b : a >= 64 ? -1 : b >= 64 ? 1 : b - a;
    });
  for (const [, file] of candidates) {
    try {
      const root = fs.realpathSync(extensionPath);
      const iconPath = fs.realpathSync(path.resolve(root, file as string));
      const relative = path.relative(root, iconPath);
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      const mime = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" } as Record<string, string>)[path.extname(iconPath).toLowerCase()];
      const stat = fs.statSync(iconPath);
      if (!mime || !stat.isFile() || stat.size === 0 || stat.size > 512 * 1024) continue;
      return `data:${mime};base64,${fs.readFileSync(iconPath).toString("base64")}`;
    } catch { /* Missing or unreadable icons use the renderer's puzzle fallback. */ }
  }
  return undefined;
}

/** Read the extension id from a real Chrome Web Store detail page only. */
export function chromeWebStoreExtensionId(input: string): string | null {
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.hostname !== CHROME_WEB_STORE_HOST) return null;
    const match = url.pathname.match(/^\/detail\/(?:[^/]+\/)?([a-p]{32})(?:\/|$)/u);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The narrow custom navigation emitted by the injected store install button. */
export function browserExtensionInstallId(input: string): string | null {
  try {
    const url = new URL(input);
    if (
      url.protocol !== "breadboard-extension:" ||
      url.hostname !== "install" ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    const id = url.pathname.match(/^\/([a-p]{32})$/u)?.[1];
    return id ?? null;
  } catch {
    return null;
  }
}

/** Chrome's documented Web Store update service, asked for this exact item. */
export function chromeWebStoreDownloadUrl(extensionId: string, chromeVersion: string): string {
  if (!isBrowserExtensionId(extensionId)) throw new Error("Invalid browser extension id.");
  if (!/^\d+(?:\.\d+){0,3}$/u.test(chromeVersion)) {
    throw new Error("Invalid Chromium version.");
  }
  const url = new URL(CHROME_WEB_STORE_UPDATE_URL);
  url.searchParams.set("response", "redirect");
  url.searchParams.set("prodversion", chromeVersion);
  url.searchParams.set("acceptformat", "crx2,crx3");
  url.searchParams.set("x", `id=${extensionId}&uc`);
  return url.toString();
}

/** Electron's net.fetch Response.url is empty. Validate each redirect before
 * following it through Chromium's request API, which also uses system proxies. */
export function downloadChromeWebStorePackage(
  extensionId: string,
  chromeVersion: string,
  createRequest: (options: ClientRequestConstructorOptions) => ClientRequest,
): Promise<Buffer> {
  const url = chromeWebStoreDownloadUrl(extensionId, chromeVersion);
  return new Promise((resolve, reject) => {
    const request = createRequest({ url, redirect: "manual" });
    let settled = false;
    let redirects = 0;
    let length = 0;
    const chunks: Buffer[] = [];
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chunks.length = 0;
      reject(error);
      request.abort();
    };
    const timer = setTimeout(() => fail(new Error("The extension download timed out. Try again.")), 60_000);
    request.on("error", fail);
    request.on("abort", () => fail(new Error("The extension download was cancelled.")));
    // In Electron 33 the writable request can close before response data arrives.
    // Completion is the response's end event; errors/aborts and the timer settle failures.
    request.on("redirect", (_status, _method, redirectUrl) => {
      if (settled) return;
      try {
        const target = new URL(redirectUrl);
        if (target.protocol !== "https:" || target.username || target.password) {
          throw new Error("Chrome Web Store redirected to an unsafe download.");
        }
        if (++redirects > 10) throw new Error("The extension download redirected too many times.");
        request.followRedirect();
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    request.on("response", (response) => {
      response.on("error", fail);
      response.on("aborted", () => fail(new Error("The extension download was interrupted. Try again.")));
      if (settled) return;
      if (response.statusCode < 200 || response.statusCode >= 300) {
        fail(new Error(`Chrome Web Store download failed with HTTP ${response.statusCode}.`));
        return;
      }
      const declared = Number(response.headers["content-length"]);
      if (Number.isFinite(declared) && declared > MAX_EXTENSION_ARCHIVE_BYTES) {
        fail(new Error("The browser extension package is too large."));
        return;
      }
      response.on("data", (chunk: Buffer) => {
        if (settled) return;
        length += chunk.length;
        if (length > MAX_EXTENSION_ARCHIVE_BYTES) {
          fail(new Error("The browser extension package is too large."));
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      response.on("end", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(Buffer.concat(chunks, length));
      });
    });
    try {
      request.setHeader("accept", "application/x-chrome-extension");
      request.end();
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * Add a Breadboard-owned install affordance to a Web Store listing. It lives
 * in a closed shadow root so the store's application CSS cannot disable or
 * restyle it, and it can only emit the validated custom navigation above.
 */
export function browserWebStoreInstallBootstrapScript(
  extensionId: string,
  state: BrowserWebStoreInstallState,
  errorMessage?: string,
): string {
  if (!isBrowserExtensionId(extensionId)) return "void 0";
  const labels: Record<BrowserWebStoreInstallState, string> = {
    available: "Add to Breadboard",
    installing: "Adding.",
    installed: "Added to Breadboard",
    failed: "Try again",
  };
  const label = labels[state];
  const enabled = state === "available" || state === "failed";
  const target = `breadboard-extension://install/${extensionId}`;
  return `(() => {
    const id = "breadboard-web-store-install";
    const cleanupKey = "__breadboardWebStoreInstallCleanup";
    if (typeof window[cleanupKey] === "function") window[cleanupKey]();
    document.getElementById(id)?.remove();
    const host = document.createElement("div");
    host.id = id;
    Object.assign(host.style, {
      all: "initial",
      position: "fixed",
      top: "260px",
      right: "max(28px, calc((100vw - 1072px) / 2))",
      width: "200px",
      maxWidth: "calc(100vw - 32px)",
      height: "42px",
      zIndex: "2147483647"
    });
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = \`button {
      box-sizing: border-box;
      appearance: none;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 100%;
      padding: 0 18px;
      border: 1px solid rgba(25, 69, 51, .22);
      border-radius: 21px;
      background: #1f684b;
      color: #fff;
      box-shadow: 0 4px 14px rgba(22, 57, 43, .2);
      font: 600 14px/20px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      white-space: nowrap;
      cursor: pointer;
    }
    button:hover { background: #18573e; }
    button:focus-visible { outline: 3px solid rgba(31, 104, 75, .3); outline-offset: 3px; }
    button:disabled { background: #e4e9e6; border-color: #d5dcd8; color: #68736d; box-shadow: none; cursor: default; }
    .error {
      box-sizing: border-box;
      position: absolute;
      top: calc(100% + 8px);
      right: 0;
      width: 280px;
      max-width: calc(100vw - 32px);
      margin: 0;
      padding: 10px 12px;
      border: 1px solid #e8c3bd;
      border-radius: 8px;
      background: #fff8f6;
      color: #8b3026;
      box-shadow: 0 4px 14px rgba(22, 57, 43, .12);
      font: 400 13px/18px system-ui, sans-serif;
      overflow-wrap: anywhere;
    }
    @media (prefers-color-scheme: dark) {
      button:disabled { background: #303733; border-color: #424b46; color: #c2cac5; }
      .error { background: #392825; border-color: #72504a; color: #ffcdc5; }
    }\`;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = ${JSON.stringify(label)};
    button.disabled = ${enabled ? "false" : "true"};
    button.setAttribute("aria-label", ${JSON.stringify(label)});
    button.addEventListener("click", () => {
      button.disabled = true;
      button.textContent = "Adding.";
      button.setAttribute("aria-label", "Adding to Breadboard");
      button.removeAttribute("aria-describedby");
      root.querySelector(".error")?.remove();
      location.href = ${JSON.stringify(target)};
    });
    root.append(style, button);
    if (${state === "failed"}) {
      const error = document.createElement("p");
      error.id = "install-error";
      error.className = "error";
      error.setAttribute("role", "alert");
      error.textContent = ${JSON.stringify(errorMessage || "Couldn't add this extension. Try again.")};
      button.setAttribute("aria-describedby", error.id);
      root.append(error);
    }
    document.documentElement.appendChild(host);
    const findChromeButton = () => {
      const roots = [document];
      for (let index = 0; index < roots.length; index += 1) {
        const current = roots[index];
        for (const element of current.querySelectorAll("*")) {
          if (element.shadowRoot) roots.push(element.shadowRoot);
        }
        for (const candidate of current.querySelectorAll("button[disabled]")) {
          if (/chrome/i.test(candidate.textContent || "")) return candidate;
        }
      }
      return null;
    };
    const nativeButtons = new Map();
    const place = () => {
      const nativeButton = findChromeButton();
      if (!nativeButton) return;
      const rect = nativeButton.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 28) return;
      if (!nativeButtons.has(nativeButton)) {
        nativeButtons.set(nativeButton, {
          visibility: nativeButton.style.getPropertyValue("visibility"),
          priority: nativeButton.style.getPropertyPriority("visibility"),
          ariaHidden: nativeButton.getAttribute("aria-hidden")
        });
        nativeButton.style.setProperty("visibility", "hidden", "important");
        nativeButton.setAttribute("aria-hidden", "true");
      }
      host.style.left = "auto";
      host.style.top = rect.top + "px";
      host.style.right = Math.max(16, innerWidth - rect.right) + "px";
      host.style.width = Math.max(200, rect.width) + "px";
      host.style.height = Math.max(42, rect.height) + "px";
    };
    let placementFrame = 0;
    const schedulePlace = () => {
      if (placementFrame) return;
      placementFrame = requestAnimationFrame(() => {
        placementFrame = 0;
        place();
      });
    };
    const observer = new MutationObserver(schedulePlace);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    const timer = setInterval(schedulePlace, 500);
    const stopTimer = setTimeout(() => clearInterval(timer), 15000);
    addEventListener("resize", schedulePlace);
    addEventListener("scroll", schedulePlace, true);
    window[cleanupKey] = () => {
      observer.disconnect();
      clearInterval(timer);
      clearTimeout(stopTimer);
      if (placementFrame) cancelAnimationFrame(placementFrame);
      removeEventListener("resize", schedulePlace);
      removeEventListener("scroll", schedulePlace, true);
      for (const [nativeButton, previous] of nativeButtons) {
        if (previous.visibility) nativeButton.style.setProperty("visibility", previous.visibility, previous.priority);
        else nativeButton.style.removeProperty("visibility");
        if (previous.ariaHidden === null) nativeButton.removeAttribute("aria-hidden");
        else nativeButton.setAttribute("aria-hidden", previous.ariaHidden);
      }
    };
    place();
  })()`;
}

export function browserWebStoreInstallCleanupScript(): string {
  return `(() => {
    const cleanup = window.__breadboardWebStoreInstallCleanup;
    if (typeof cleanup === "function") cleanup();
    delete window.__breadboardWebStoreInstallCleanup;
    document.getElementById("breadboard-web-store-install")?.remove();
  })()`;
}

function extensionIdFromBytes(bytes: Buffer): string {
  let id = "";
  for (const byte of bytes.subarray(0, 16)) {
    id += String.fromCharCode(97 + (byte >>> 4), 97 + (byte & 0x0f));
  }
  return id;
}

export function chromeExtensionIdFromPublicKey(publicKey: Buffer): string {
  return extensionIdFromBytes(createHash("sha256").update(publicKey).digest());
}

interface ProtoField {
  number: number;
  bytes: Buffer;
}

function readProtoVarint(buffer: Buffer, start: number): { value: number; next: number } {
  let value = 0;
  let multiplier = 1;
  for (let offset = start; offset < buffer.length && offset < start + 10; offset += 1) {
    const byte = buffer[offset];
    if (byte === undefined) break;
    value += (byte & 0x7f) * multiplier;
    if (!Number.isSafeInteger(value)) throw new Error("Invalid CRX protobuf integer.");
    if ((byte & 0x80) === 0) return { value, next: offset + 1 };
    multiplier *= 128;
  }
  throw new Error("Truncated CRX protobuf integer.");
}

function protoLengthDelimitedFields(buffer: Buffer): ProtoField[] {
  const fields: ProtoField[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    const tag = readProtoVarint(buffer, offset);
    offset = tag.next;
    const fieldNumber = Math.floor(tag.value / 8);
    const wireType = tag.value & 7;
    if (fieldNumber <= 0) throw new Error("Invalid CRX protobuf field.");
    if (wireType === 2) {
      const length = readProtoVarint(buffer, offset);
      offset = length.next;
      const end = offset + length.value;
      if (end > buffer.length) throw new Error("Truncated CRX protobuf field.");
      if (fields.length >= 128) throw new Error("Too many CRX header fields.");
      fields.push({ number: fieldNumber, bytes: buffer.subarray(offset, end) });
      offset = end;
    } else if (wireType === 0) {
      offset = readProtoVarint(buffer, offset).next;
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      throw new Error("Unsupported CRX protobuf field.");
    }
    if (offset > buffer.length) throw new Error("Truncated CRX protobuf field.");
  }
  return fields;
}

function proofField(fields: ProtoField[], number: number): Buffer {
  const found = fields.filter(field => field.number === number);
  if (found.length !== 1 || !found[0]?.bytes.length) throw new Error("Invalid CRX signature header.");
  return found[0].bytes;
}

// The extension id authenticates the developer key. Verify the signed bytes
// too, before unpacking or showing a permission prompt for this package.
// Chromium's components/crx_file/crx3.proto specifies the exact wire format.
function verifyPackage(publicKey: Buffer, signature: Buffer, zip: Buffer, signedHeader?: Buffer, type = "rsa") {
  const key = createPublicKey({ format: "der", type: "spki", key: publicKey });
  const verifier = createVerify(signedHeader ? "sha256" : "sha1");
  if (signedHeader) {
    const length = Buffer.alloc(4);
    length.writeUInt32LE(signedHeader.length);
    verifier.update("CRX3 SignedData\0").update(length).update(signedHeader);
  }
  if (key.asymmetricKeyType !== type || !verifier.update(zip).verify(key, signature)) {
    throw new Error("The extension package signature is invalid.");
  }
}

function crxPayload(
  archive: Buffer,
  expectedExtensionId: string,
): { zip: Buffer; publicKey: Buffer } {
  if (archive.length > MAX_EXTENSION_ARCHIVE_BYTES) {
    throw new Error("The browser extension package is too large.");
  }
  if (archive.length < 16 || archive.subarray(0, 4).toString("ascii") !== "Cr24") {
    throw new Error("The Web Store returned an invalid CRX package.");
  }
  const version = archive.readUInt32LE(4);
  let zipOffset = 0;
  let publicKey: Buffer;
  if (version === 2) {
    const publicKeyLength = archive.readUInt32LE(8);
    const signatureLength = archive.readUInt32LE(12);
    zipOffset = 16 + publicKeyLength + signatureLength;
    if (publicKeyLength === 0 || signatureLength === 0 || zipOffset > archive.length) {
      throw new Error("The Web Store returned a truncated CRX2 package.");
    }
    publicKey = archive.subarray(16, 16 + publicKeyLength);
    if (chromeExtensionIdFromPublicKey(publicKey) !== expectedExtensionId) {
      throw new Error("The CRX signing key does not match this Web Store item.");
    }
    verifyPackage(publicKey, archive.subarray(16 + publicKeyLength, zipOffset), archive.subarray(zipOffset));
  } else if (version === 3) {
    const headerLength = archive.readUInt32LE(8);
    zipOffset = 12 + headerLength;
    if (headerLength === 0 || zipOffset > archive.length) {
      throw new Error("The Web Store returned a truncated CRX3 package.");
    }
    const header = protoLengthDelimitedFields(archive.subarray(12, zipOffset));
    const signed = proofField(header, 10000);
    const crxId = proofField(protoLengthDelimitedFields(signed), 1);
    if (crxId.length !== 16 || extensionIdFromBytes(crxId) !== expectedExtensionId) {
      throw new Error("The signed CRX id does not match this Web Store item.");
    }
    const proof = header
      .filter((field) => field.number === 2 || field.number === 3)
      .map(field => {
        const fields = protoLengthDelimitedFields(field.bytes);
        return { key: proofField(fields, 1), signature: proofField(fields, 2), type: field.number === 2 ? "rsa" : "ec" };
      })
      .find(candidate => chromeExtensionIdFromPublicKey(candidate.key) === expectedExtensionId);
    if (!proof) throw new Error("The CRX3 signing key does not match this Web Store item.");
    publicKey = proof.key;
    verifyPackage(publicKey, proof.signature, archive.subarray(zipOffset), signed, proof.type);
  } else {
    throw new Error(`Unsupported CRX version ${version}.`);
  }
  const zip = archive.subarray(zipOffset);
  if (zip.length < 4 || zip.readUInt32LE(0) !== 0x04034b50) {
    throw new Error("The CRX package has no ZIP payload.");
  }
  return { zip, publicKey };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let value = 0xffffffff;
  for (const byte of buffer) {
    const tableValue = CRC32_TABLE[(value ^ byte) & 0xff];
    if (tableValue === undefined) throw new Error("CRC table is incomplete.");
    value = tableValue ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function zipEndOfCentralDirectory(zip: Buffer): number {
  const minimum = Math.max(0, zip.length - 22 - 0xffff);
  for (let offset = zip.length - 22; offset >= minimum; offset -= 1) {
    if (zip.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw new Error("The extension ZIP directory is missing.");
}

function safeZipRelativePath(rawName: Buffer, utf8: boolean): string {
  const name = utf8
    ? new TextDecoder("utf-8", { fatal: true }).decode(rawName)
    : rawName.toString("ascii");
  const normalized = name.replace(/\\/gu, "/");
  if (
    !normalized ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    /^[a-z]:/iu.test(normalized)
  ) {
    throw new Error("The extension ZIP contains an unsafe path.");
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) {
    throw new Error("The extension ZIP contains an unsafe path.");
  }
  return segments.join(path.sep);
}

function unpackZip(zip: Buffer, destination: string): void {
  const eocd = zipEndOfCentralDirectory(zip);
  const disk = zip.readUInt16LE(eocd + 4);
  const centralDisk = zip.readUInt16LE(eocd + 6);
  const entriesOnDisk = zip.readUInt16LE(eocd + 8);
  const entryCount = zip.readUInt16LE(eocd + 10);
  const centralSize = zip.readUInt32LE(eocd + 12);
  const centralOffset = zip.readUInt32LE(eocd + 16);
  if (
    disk !== 0 ||
    centralDisk !== 0 ||
    entriesOnDisk !== entryCount ||
    entryCount > MAX_EXTENSION_FILES ||
    centralOffset + centralSize > eocd
  ) {
    throw new Error("The extension ZIP directory is unsupported.");
  }
  const destinationRoot = path.resolve(destination);
  const seen = new Set<string>();
  let totalUnpacked = 0;
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("The extension ZIP directory is truncated.");
    }
    const flags = zip.readUInt16LE(offset + 8);
    const method = zip.readUInt16LE(offset + 10);
    const expectedCrc = zip.readUInt32LE(offset + 16);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const unpackedSize = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const externalAttributes = zip.readUInt32LE(offset + 38);
    const localOffset = zip.readUInt32LE(offset + 42);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    if (next > zip.length) throw new Error("The extension ZIP entry is truncated.");
    if ((flags & 1) !== 0 || (method !== 0 && method !== 8)) {
      throw new Error("The extension ZIP uses an unsupported encoding.");
    }
    const unixMode = externalAttributes >>> 16;
    if ((unixMode & 0o170000) === 0o120000) {
      throw new Error("The extension ZIP contains a symbolic link.");
    }
    const rawName = zip.subarray(offset + 46, offset + 46 + nameLength);
    const relative = safeZipRelativePath(rawName, (flags & 0x0800) !== 0);
    const duplicateKey = process.platform === "win32" ? relative.toLocaleLowerCase("en-US") : relative;
    if (seen.has(duplicateKey)) throw new Error("The extension ZIP contains duplicate paths.");
    seen.add(duplicateKey);
    const target = path.resolve(destinationRoot, relative);
    if (target !== destinationRoot && !target.startsWith(`${destinationRoot}${path.sep}`)) {
      throw new Error("The extension ZIP contains an unsafe path.");
    }
    if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error("The extension ZIP local entry is truncated.");
    }
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    const localName = zip.subarray(localOffset + 30, localOffset + 30 + localNameLength);
    if (!localName.equals(rawName)) throw new Error("The extension ZIP entry names disagree.");
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zip.length) throw new Error("The extension ZIP data is truncated.");
    const isDirectory = rawName.at(-1) === 0x2f || rawName.at(-1) === 0x5c;
    if (isDirectory) {
      fs.mkdirSync(target, { recursive: true });
      offset = next;
      continue;
    }
    totalUnpacked += unpackedSize;
    if (totalUnpacked > MAX_EXTENSION_UNPACKED_BYTES) {
      throw new Error("The unpacked browser extension is too large.");
    }
    const compressed = zip.subarray(dataStart, dataEnd);
    const contents = method === 0
      ? Buffer.from(compressed)
      // zlib requires a positive limit even for a deflated empty file. The
      // exact size and CRC are still checked before anything is written.
      : inflateRawSync(compressed, { maxOutputLength: Math.max(1, unpackedSize) });
    if (contents.length !== unpackedSize || crc32(contents) !== expectedCrc) {
      throw new Error("The extension ZIP entry failed its integrity check.");
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents, { flag: "wx" });
    offset = next;
  }
  if (offset !== centralOffset + centralSize) {
    throw new Error("The extension ZIP directory size is inconsistent.");
  }
}

/** Resolve only the name for review. Chromium still receives the original
 * message key and handles localization for the installed extension. */
function reviewManifest(directory: string, manifest: Record<string, unknown>) {
  const key = typeof manifest.name === "string" && /^__MSG_([a-z0-9_]+)__$/i.exec(manifest.name)?.[1];
  const locale = manifest.default_locale;
  if (!key || typeof locale !== "string" || !/^[a-z]{2,3}(?:_[a-z0-9]{2,8}){0,2}$/i.test(locale)) return manifest;
  try {
    const file = path.join(directory, "_locales", locale, "messages.json");
    if (fs.statSync(file).size > 2 * 1024 * 1024) return manifest;
    const messages = JSON.parse(fs.readFileSync(file, "utf8"));
    const name = messages[key]?.message;
    if (typeof name === "string" && name.trim()) return { ...manifest, name };
  } catch { /* Use the package ID if the translation is missing. */ }
  return manifest;
}

/**
 * Stage the validated package outside the installed directory. Read permission
 * requests from this exact manifest before allowing Electron to run any code.
 */
export function stageChromeWebStorePackage(
  configDir: string,
  extensionId: string,
  archive: Buffer,
) {
  if (!isBrowserExtensionId(extensionId)) throw new Error("Invalid browser extension id.");
  const { zip, publicKey } = crxPayload(archive, extensionId);
  const root = path.join(configDir, BROWSER_EXTENSIONS_DIRECTORY);
  fs.mkdirSync(root, { recursive: true });
  const staging = fs.mkdtempSync(path.join(root, `.${extensionId}-`));
  const installed = path.join(root, extensionId);
  let staged = true;
  const discard = () => {
    if (!staged) return;
    fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
    staged = false;
  };
  try {
    unpackZip(zip, staging);
    const manifestPath = path.join(staging, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
    const manifestRecord = manifest as Record<string, unknown>;
    if (
      !manifest ||
      typeof manifest !== "object" ||
      Array.isArray(manifest) ||
      (manifestRecord.manifest_version !== 2 && manifestRecord.manifest_version !== 3) ||
      typeof manifestRecord.name !== "string" ||
      typeof manifestRecord.version !== "string"
    ) {
      throw new Error("The browser extension manifest is invalid.");
    }
    // Preserve the declared permissions for the session’s extension APIs.
    manifestRecord.key = publicKey.toString("base64");
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    return {
      manifest: reviewManifest(staging, manifestRecord),
      discard,
      install() {
        if (!staged) throw new Error("Extension package is no longer available.");
        // Windows scanners can briefly hold an unpacked directory. Do not
        // remove an existing installation before the new one is in place.
        const previous = staging + ".previous";
        const replacing = fs.existsSync(installed);
        if (replacing) renameWithRetrySync(installed, previous);
        try { renameWithRetrySync(staging, installed); }
        catch (error) {
          if (replacing) renameWithRetrySync(previous, installed);
          throw error;
        }
        staged = false;
        if (replacing) {
          try { fs.rmSync(previous, { recursive: true, force: true }); }
          catch {
            void fs.promises.rm(previous, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
          }
        }
        return installed;
      },
    };
  } catch (error) {
    discard();
    throw error;
  }
}

export function installChromeWebStorePackage(configDir: string, extensionId: string, archive: Buffer): string {
  const staged = stageChromeWebStorePackage(configDir, extensionId, archive);
  try { return staged.install(); }
  finally { staged.discard(); }
}
