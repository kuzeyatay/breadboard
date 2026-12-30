// The same bridge exchange also runs on Node for transport tests.
async function importKey(raw: string) {
  const bytes = new Uint8Array(raw.match(/../g)!.map(b => parseInt(b, 16)));
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export const linkCrypto = {
  async encrypt(key: string, plain: Uint8Array, info: Uint8Array) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: info as BufferSource },
      await importKey(key), plain as BufferSource);
    const packet = new Uint8Array(12 + body.byteLength);
    packet.set(iv);
    packet.set(new Uint8Array(body), 12);
    return packet;
  },
  async decrypt(key: string, packet: Uint8Array, info: Uint8Array) {
    return new Uint8Array(await crypto.subtle.decrypt({
      name: "AES-GCM", iv: packet.slice(0, 12), additionalData: info as BufferSource,
    }, await importKey(key), packet.subarray(12) as BufferSource));
  },
};
