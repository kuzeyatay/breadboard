type Crypto = {
  encrypt: (secret: string, data: Uint8Array, info: Uint8Array) => Promise<Uint8Array>;
  decrypt: (secret: string, packet: Uint8Array, info: Uint8Array) => Promise<Uint8Array>;
};
export class BridgeError extends Error {}
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (data: Uint8Array) => new TextDecoder().decode(data);
const lost = "Couldn’t reach this pairing. Open Mobile access on your computer and scan a fresh code.";

export async function bridgeRequest(host: string, path: string, key: string, init: RequestInit,
  transport: typeof fetch, crypto: Crypto) {
  const parts = /^qr:(join|[a-f0-9-]{36}):([0-9a-f]{64})$/.exec(key);
  if (!parts || (parts[1] === "join") !== (path === "pair")) throw new BridgeError(lost);
  const [, id, secret] = parts;
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((v, k) => { headers[k.toLowerCase()] = v; });
  const info = encode(JSON.stringify({ method: init.method ?? "GET", path, headers, time: Date.now() }));
  const body = typeof init.body === "string" ? encode(init.body) : init.body as Uint8Array | undefined;
  const plain = new Uint8Array(4 + info.length + (body?.length || 0));
  new DataView(plain.buffer).setUint32(0, info.length);
  plain.set(info, 4);
  if (body) plain.set(body, 4 + info.length);
  const packet = await crypto.encrypt(secret, plain, encode("breadboard-v1:request:" + id));
  const nonce = Array.from(packet.subarray(0, 12), b => b.toString(16).padStart(2, "0")).join("");
  const res = await transport(host + "/bridge", { method: "POST", credentials: "omit", redirect: "error",
    signal: init.signal, headers: { "Content-Type": "application/octet-stream", "X-Breadboard-Session": id },
    body: packet as BodyInit });
  // A relay error or a forged response must never clear a phone's saved data.
  if (!res.ok) {
    if (id === "join" && [404, 410].includes(res.status)) throw new BridgeError("This code expired or was used. Show a new code on your computer.");
    if (res.status === 413) throw new BridgeError("The relay couldn’t carry this file. Send it with Ferry.");
    throw new BridgeError(lost);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  let data: Uint8Array;
  try { data = await crypto.decrypt(secret, bytes, encode("breadboard-v1:response:" + id + ":" + nonce)); }
  catch { throw new BridgeError("Couldn’t verify the response from this computer. Check Mobile access."); }
  const count = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0);
  if (count < 1 || count > 16_384 || count + 4 > data.length) throw new BridgeError(lost);
  const metadata = JSON.parse(decode(data.subarray(4, 4 + count)));
  const content = data.subarray(4 + count);
  return {
    status: Number(metadata.status), ok: metadata.status >= 200 && metadata.status <= 299,
    headers: new Headers(metadata.etag ? { etag: metadata.etag } : {}),
    async arrayBuffer() { return content.slice().buffer; },
    async json() { return JSON.parse(decode(content)); },
  };
}
