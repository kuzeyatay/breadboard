import * as fs from "node:fs";
import * as path from "node:path";

export function readBoundedFile(file: string, limit: number): Buffer {
  const name = path.basename(file);
  if (!fs.lstatSync(file).isFile()) throw new Error(`${name} must be a regular file.`);
  const fd = fs.openSync(file, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${name} must be a regular file.`);
    const size = stat.size;
    if (size > limit) throw new Error(`${name} exceeds its supported size.`);
    const bytes = Buffer.allocUnsafe(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== size) throw new Error(`${name} changed while Breadboard was reading it.`);
    return bytes.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

/** Read desktop settings, including BOM-marked Windows encodings. */
export function readSettingsJson(file: string, limit: number): {
  value: unknown;
  byteLength: number;
  hasByteOrderMark: boolean;
} {
  const bytes = readBoundedFile(file, limit);
  let encoding = "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = "utf-16be";
  const hasByteOrderMark = encoding !== "utf-8" ||
    (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf);
  try {
    const value: unknown = JSON.parse(new TextDecoder(encoding, { fatal: true }).decode(bytes));
    return { value, byteLength: bytes.length, hasByteOrderMark };
  } catch {
    // Parser errors can include the original file contents.
    throw new SyntaxError(`${path.basename(file)} does not contain valid JSON.`);
  }
}
