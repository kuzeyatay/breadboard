# liquid-glass (vendored)

These files come from https://github.com/bilalgursen/liquid-glass (MIT, see LICENSE).
When updating from upstream, reapply the Breadboard patches (search for `BREADBOARD PATCH`).

## Terminal rendering

- The wallpaper and lens contexts use flat geometry and omit the WebGL depth buffer by default.
  To restore the old context attributes, set `localStorage.setItem("breadboard:glass-no-depth", "0")`
  in a disposable dashboard profile and reload. Removing the key and reloading restores the default.
  Both paths use the same shaders, sampling, colors, pixel ratio and frame scheduling.
  See the [matched graphics measurements](../../../../docs/qa/graphics-depth-2026-12-14.md).

- Hidden glass pauses by default. In a disposable dashboard profile,
  set `localStorage.setItem("breadboard:pause-hidden-glass", "0")` and reload
  to roll back. Remove that key and reload to restore the default. The ambient canvas
  calls `setWallpaperHidden` only for its own document. The engine coalesces
  pending paints until visibility returns. An explicit `breadboard:prepare-terminal`
  event can still seek the wallpaper and refresh dirty lenses synchronously.
  Keep interactive glass at the display cadence. See the
  [presentation checks](../../../../docs/qa/glass-2026-12-13.md).
- `src/app/components/ambient-canvas.tsx` sends each new frame to `engine.wallpaper`.
  GlassLayer and GlassPopup opt into that texture for Terminal refraction and reflection.
  The engine uploads it once on demand. The wallpaper uses even pixel dimensions
  so the first mip filters complete 2×2 blocks. Wallpaper frost stops at this level
  to preserve the fine rings on light backgrounds. A lens crossed by
  a ring redraws on that same frame. The engine spreads slow colour updates across
  frames and synchronizes all lenses on resize, resume and the end of a fade.
- `engine.ts` draws successive wallpaper lenses into tiles before copying them
  into their own canvases. Keep tile origins even on both axes because the
  shader derives edge coverage from adjacent pixels. A change to the pointer
  light alone reuses the measured lens. Separate scrollable menus leave the
  backdrop and the controls around them untouched.
- `glass-layer.tsx` applies `bezelLimit` using the host radius it already measured.
  `src/app/new-tab/terminal-glass.tsx` supplies the limit and the wallpaper selector.
- Each intersection observer in `glass-layer.tsx`, `glass-lens.tsx` and
  `glass-popup.tsx` watches a single host. Use the last entry in a batch.
  A quick hide and reveal can otherwise leave a card showing the previous
  wallpaper until another visibility change. The reverse order can leave an
  offscreen card painting. Both cases are exercised in
  [the motion test](../../../tests/terminal-glass-motion-ui.test.mjs).
- `glass-lens.tsx` marks the Gardens track as `staticTrack`. The selection moves over
  cached labels until the track content, colours or geometry change.
- `glass-popup.tsx` skips measurements of closed panels, reuses the visible item's
  reveal list until the contents change and moves the shadow with a transform.
  The control retains its appearance until the surface can draw.

## Other local changes

- engine.ts `roundRect` draws squircle corners, except for a host whose CSS asks for round ones
  (`corner-shape: round`: `GlassLens.roundCorners` / `uRoundCorners`, read in glass-layer.tsx).
- engine.ts `set`/`send`: the per-frame uniform arrays are refilled in place (a count), not emptied
  and pushed into again, and the "frame unchanged" copy reuses its array: same values to the GPU,
  about 40% less garbage on the Terminal (measured 2026-12-09).
- dom-snapshot.ts `drawChildren` checks `skip` before reading a child's style and box: the same
  picture, less work per glass refresh (renderer CPU about 18% lower on the Terminal).
- glass-button.tsx (from liquidglass.onemorethink.dev/r/button.json): a plain `<button>` instead of
  `@ui-sdk/react`'s, and a `layer` prop passed to its GlassLayer (`backdrop`, `except`, `blur`, `optics`).
- glass-popup.tsx `readColours`: a host's `--glass-tint` colours the control's glass and its surface (a
  Terminal widget keeps its colour as its panel opens). Radix popups are wired to it in
  `src/app/components/glass-radix-popup.tsx`.
- glass-popup.tsx `lensFor`: the control keeps its own corner radius (not a pill) and its bevel stays
  inside it; the page picture (`drawDom`/`drawAround`) is the Terminal's wallpaper canvas only, as for
  GlassLayer's `backdrop`/`except`, instead of the whole document on every frame of an opening.
- glass-popup.tsx: the control and the surface listen for `glass-measure` (as GlassLayer does) and read
  their colours again, so a Spotify song change recolours the rim on every frame of its fade.
- glass-lens.tsx `landingLight` prop (default on): off, the lens lands without its brief light
  (the Terminal's Gardens switcher, where the glow read as the pill changing colour).

- The Terminal calendar uses `data-glass-clear`. In `glass-popup.tsx`, `readColours` picks the
  clear tint from the page theme even if the surrounding background is still changing.
- Dock triggers use the original click event. The panel registers before paint, and the quick
  stretch in `glass-popup.tsx` starts with forward velocity. Its opening speed is set by
  `QUICK.stretch.open` in `engine.ts`. Closing still plays the motion in reverse.
- engine.ts `MORPH_GLOW`: a popup's opening light is softer and shorter, with little halo (it washed
  the Terminal panels white and haloed Spotify's).
- engine.ts `frame`/`relightDue`: a pointer that only moved redraws only glass whose rim light turns;
  glass over 160 px from the pointer turns at most every 250 ms (and once when it rests).
