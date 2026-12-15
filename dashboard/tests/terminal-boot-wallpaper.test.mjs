import assert from "node:assert/strict";
import test from "node:test";
import { BOOT_SIZE, bootWallpaperImage, encodeBootWallpaper } from "../src/lib/terminal-boot-wallpaper.ts";
import { randomAmbientPalette, RANDOM_AMBIENT_PERIOD_MS } from "../src/lib/random-ambient-palette.ts";

const pixels = new Uint8ClampedArray(BOOT_SIZE[0] * BOOT_SIZE[1] * 4);
for (let i = 0; i < pixels.length; i += 4) pixels.set([97, 88, 132, 255], i);

function open(record, reduced = false) {
  // layout.tsx serializes this function into the document head, with no
  // imports or module scope. Intercept the pixels passed to the PNG encoder.
  let result;
  const context = {
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: image => { result = image.data; },
  };
  const document = { createElement: () => ({ getContext: () => context, toDataURL: () => result }) };
  const window = { matchMedia: () => ({ matches: reduced }) };
  const bootstrap = Function("document", "window", `return (${bootWallpaperImage})`)(document, window);
  return bootstrap(record, 63_000, true, randomAmbientPalette, RANDOM_AMBIENT_PERIOD_MS);
}

test("the first frame keeps album and reduced-motion pixels while live random colors advance", () => {
  const album = encodeBootWallpaper(pixels, false, 1_000);
  const random = encodeBootWallpaper(pixels, true, 1_000);
  assert.deepEqual(open(album), pixels);
  assert.deepEqual(open(random, true), pixels);
  assert.notDeepEqual(open(random), pixels);
});

test("a broken timestamp or pixel buffer cannot paint a black boot frame", () => {
  const saved = JSON.parse(encodeBootWallpaper(pixels, true, 1_000));
  for (const bad of [{ t: null }, { t: 64_000 }, { random: "false" }, { px: saved.px.slice(1) },
    { px: "?".repeat(saved.px.length) }]) {
    assert.equal(open(JSON.stringify({ ...saved, ...bad })), null);
  }
});
