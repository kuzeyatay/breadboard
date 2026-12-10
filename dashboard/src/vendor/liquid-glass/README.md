# liquid-glass (vendored)

Verbatim copies of `engine.ts`, `dom-snapshot.ts`, `glass-layer.tsx` and `glass-lens.tsx` from
https://github.com/bilalgursen/liquid-glass (MIT, see LICENSE). Do not edit them here; update by
copying the files again, then re-apply the Breadboard patches (search "BREADBOARD PATCH"):

- engine.ts `roundRect` draws squircle corners, except for a host whose CSS asks for round ones
  (`corner-shape: round`: `GlassLens.roundCorners` / `uRoundCorners`, read in glass-layer.tsx).
- engine.ts `set`/`send`: the per-frame uniform arrays are refilled in place (a count), not emptied
  and pushed into again, and the "frame unchanged" copy reuses its array: same values to the GPU,
  about 40% less garbage on the Terminal (measured 2026-12-09).
- dom-snapshot.ts `drawChildren` checks `skip` before reading a child's style and box: the same
  picture, less work per glass refresh (renderer CPU about 18% lower on the Terminal).
- glass-lens.tsx `landingLight` prop (default on): off, the lens lands without its brief light
  (the Terminal's Gardens switcher, where the glow read as the pill changing colour).

Breadboard's own wiring lives in `src/app/new-tab/terminal-glass.tsx`
(the glass on Terminal widgets) and `src/app/components/ambient-canvas.tsx` (the wallpaper as a
canvas, so the glass's page snapshot can picture it).
