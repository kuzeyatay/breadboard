import { AESEncryptionKey, AESSealedData, aesDecryptAsync, aesEncryptAsync } from "expo-crypto";

// Delegate bulk encryption to the OS so sending a video doesn't stall the UI.
export const linkCrypto = {
  async encrypt(secret: string, plain: Uint8Array, additionalData: Uint8Array) {
    const key = await AESEncryptionKey.import(secret, "hex");
    const sealed = await aesEncryptAsync(plain, key, { additionalData });
    return sealed.combined("bytes");
  },
  async decrypt(secret: string, packet: Uint8Array, additionalData: Uint8Array) {
    const key = await AESEncryptionKey.import(secret, "hex");
    return aesDecryptAsync(AESSealedData.fromCombined(packet), key, { additionalData });
  },
};
