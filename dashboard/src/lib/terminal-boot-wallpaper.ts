// The Terminal's wallpaper as it last looked, painted before the first frame
// (app/layout.tsx) so a new Terminal opens on its wallpaper, not on a bare
// background that the wallpaper then replaces. components/ambient-canvas.tsx
// keeps the picture and fades from it into the live wallpaper.
//
// The random-colours wallpaper is a function of the clock (lib/random-ambient-palette),
// so a picture kept an hour ago has an hour-old colour. Its light is moved to
// the colour it has now before it is painted: shown as kept, it opened in the
// old colour and changed a moment later.

export const BOOT_SIZE = [64, 40] as const;
export const bootWallpaperKey = (theme: string) => `breadboard:terminal-wallpaper:${theme}`;

/** What is kept: the picture's pixels (RGB), when it was taken, and whether its light was the random colours. */
export type BootWallpaper = { v: 2; t: number; random: boolean; px: string };

export function encodeBootWallpaper(rgba: Uint8ClampedArray, random: boolean, t: number): string {
  let bytes = "";
  for (let i = 0; i < rgba.length; i += 4) bytes += String.fromCharCode(rgba[i], rgba[i + 1], rgba[i + 2]);
  return JSON.stringify({ v: 2, t, random, px: btoa(bytes) } satisfies BootWallpaper);
}

/**
 * The kept picture as an image, its light moved to now's colour.
 * Self-contained: layout.tsx inlines it (with the palette function) into a
 * script that runs before the first paint. Returns a PNG data URL, or null.
 */
export function bootWallpaperImage(
  kept: string | null, now: number, dark: boolean,
  palette: (cycle: number) => string[], period: number,
): string | null {
  const [W, H] = [64, 40];
  let saved: BootWallpaper;
  try { saved = JSON.parse(kept ?? "null"); } catch { return null; }
  if (!saved || saved.v !== 2) return null;
  const bytes = atob(saved.px);
  if (bytes.length !== W * H * 3) return null;
  const rgb = (hsl: string) => {
    const [h, s, l] = (hsl.match(/[\d.]+/g) ?? []).map(Number);
    const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
    return [0, 8, 4].map(n => { const k = (n + h / 30) % 12; return 255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))); });
  };
  const mean = (colors: string[]) => colors.map(rgb).reduce((sum, c) => sum.map((v, i) => v + c[i] / colors.length), [0, 0, 0]);
  // The light's colour at a time: the previous palette blending into the
  // current one over the first 60% of each cycle, ease-in-out (spotify-ambient-background.module.css).
  const light = (time: number) => {
    const cycle = Math.floor(time / period);
    const p = Math.min(1, (time - cycle * period) / (0.6 * period));
    const e = p * p * (3 - 2 * p);
    const [from, to] = [mean(palette(cycle - 1)), mean(palette(cycle))];
    return from.map((v, i) => v + (to[i] - v) * e);
  };
  const base = dark ? [9, 16, 20] : [238, 243, 237];
  const [was, is] = saved.random ? [light(saved.t), light(now)] : [base, base];
  const along = was.map((v, i) => v - base[i]);
  const length = along.reduce((sum, v) => sum + v * v, 0) || 1;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const context = canvas.getContext("2d");
  if (!context) return null;
  const image = context.createImageData(W, H);
  for (let i = 0; i < W * H; i++) {
    const pixel = [0, 1, 2].map(c => bytes.charCodeAt(i * 3 + c));
    // How much of the light is in this pixel, over the background.
    const amount = Math.max(0, Math.min(1, pixel.reduce((sum, v, c) => sum + (v - base[c]) * along[c], 0) / length));
    for (let c = 0; c < 3; c++) image.data[i * 4 + c] = pixel[c] + amount * (is[c] - was[c]);
    image.data[i * 4 + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL();
}
