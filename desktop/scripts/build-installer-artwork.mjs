// Regenerate the NSIS resources from the same vector mark as the startup screen.
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const sharp = createRequire(new URL("../../dashboard/package.json", import.meta.url))("sharp");
const source = await fs.readFile(path.join(desktop, "src/startup/breadboard-icon.svg"), "utf8");
const mark = Buffer.from(source.replaceAll("#ffffff", "#000000"));
const output = path.join(desktop, "assets/installer-artwork");
await fs.mkdir(output, { recursive: true });

function render(size) {
  return sharp(mark, { density: 384 }).resize(size, size);
}

const sizes = [16, 24, 32, 48, 64, 128, 256];
const frames = await Promise.all(sizes.map(size => render(size).png().toBuffer()));
const directory = Buffer.alloc(6 + 16 * sizes.length);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(sizes.length, 4);
let offset = directory.length;
for (const [index, frame] of frames.entries()) {
  const entry = 6 + 16 * index;
  const dimension = sizes[index] === 256 ? 0 : sizes[index];
  directory[entry] = directory[entry + 1] = dimension;
  directory.writeUInt16LE(1, entry + 4);
  directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(frame.length, entry + 8);
  directory.writeUInt32LE(offset, entry + 12);
  offset += frame.length;
}
await fs.writeFile(path.join(output, "breadboard.ico"), Buffer.concat([directory, ...frames]));

// Modern UI expects opaque 24-bit Windows bitmaps with bottom-up, padded scanlines.
async function writePanel(name, width, height, size, left, top) {
  const pixels = await sharp({ create: { width, height, channels: 3, background: "white" } })
    .composite([{ input: await render(size).png().toBuffer(), left, top }])
    .removeAlpha().raw().toBuffer();
  const stride = Math.ceil(width * 3 / 4) * 4;
  const bitmap = Buffer.alloc(54 + stride * height);
  bitmap.write("BM");
  bitmap.writeUInt32LE(bitmap.length, 2);
  bitmap.writeUInt32LE(54, 10);
  bitmap.writeUInt32LE(40, 14);
  bitmap.writeInt32LE(width, 18);
  bitmap.writeInt32LE(height, 22);
  bitmap.writeUInt16LE(1, 26);
  bitmap.writeUInt16LE(24, 28);
  bitmap.writeUInt32LE(stride * height, 34);
  for (let y = 0; y < height; y++) {
    // Grayscale artwork has identical BGR and RGB channel values.
    pixels.copy(bitmap, 54 + (height - 1 - y) * stride, y * width * 3, (y + 1) * width * 3);
  }
  await fs.writeFile(path.join(output, name), bitmap);
}

await writePanel("header.bmp", 150, 57, 48, 94, 4);
await writePanel("sidebar.bmp", 164, 314, 106, 29, 34);
