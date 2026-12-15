# Hiding inactive guest pages · 15 December 2026

**Keep the current shell layout.** Neither change produced sustained savings with 26 live tabs. One minute after 50 switches, skipping content used 277 MiB more than the control, including 243 MiB more in the GPU process. Collapsing the guests used 5 MiB more. The first matching pixel was slower at p95 in both trials. One sample during the collapse test was neither the outgoing nor the expected marker.

The [content visibility comparison](guest-skip-2026-12-15.json) and [collapsed layout comparison](guest-collapse-2026-12-15.json) share one control. The run order was skip, control, collapse. Each column represents one launch. The values describe these runs only.

| Combined Windows private commit in MiB | Current layout | Skip contents | Collapse |
| --- | ---: | ---: | ---: |
| Loaded, before treatment | 4,635 | 4,629 | 4,555 |
| After 60 seconds of reading | 3,261 | 3,233 | 3,304 |
| After revisiting all tabs | 4,154 | 4,112 | 4,140 |
| Immediately after switching | 3,699 | 3,961 | 3,694 |
| 60 seconds later | 3,534 | 3,811 | 3,539 |
| Minimized | 3,564 | 3,814 | 3,534 |
| Restored | 3,709 | 4,314 | 3,681 |

The total counts each renderer and GPU process once. It excludes VRAM, the main process and services. With content skipping, the increase after restoration was 606 MiB. The large changes between checkpoints make the timing of the Windows sample important.

| Interaction or CPU measurement | Current layout | Skip contents | Collapse |
| --- | ---: | ---: | ---: |
| First click p50, ms | 21.8 | 22.7 | 21.7 |
| First click p95, ms | 39.1 | 29.5 | 34.0 |
| Slowest first click, ms | 116.9 | 185.6 | 128.0 |
| First correct marker p95, ms | 33.2 | 35.3 | 36.4 |
| Through verified marker click p95, ms | 42.0 | 45.7 | 45.9 |
| Outgoing samples / unexpected samples | 1 / 0 | 0 / 0 | 2 / 1 |
| Whole-tree CPU seconds while reading | 20.672 | 24.183 | 20.561 |
| Whole-tree CPU seconds during 50 switches | 19.406 | 16.516 | 16.516 |

All 25 secondary pages kept their dimensions and all nine sites retained their scroll position. There were 25 inert hosts at the initial, reading, revisit and restore checkpoints, and 23 one minute after switching. All launches ran at 60 Hz and 125% scaling. The local fixture returned nine unavailable video transcription responses and two unauthenticated voice responses per launch. Some local favicons were missing.

## What changed

The [earlier activity measurements](idle-renderers-2026-12-15.md) found that hidden guest pages retained resources even though the hidden groups had zero observed animation callbacks. The [window shell](../../desktop/src/window-shell/surfaces.ts) normally sets a hidden guest's visibility to hidden, disables pointer events and makes the element inert. The new [QA-only experiment](../../qa/electron/residency-layout.ts) marks already loaded local guests after the controller comes forward. It tests two ways to reduce work when those elements are inert. The rules stop applying when preview or normal selection clears the inert state.

- The collapse diagnostic applies `display: none` to the hidden guest. [Electron's webview documentation](https://www.electronjs.org/docs/latest/api/webview-tag) explains that the guest uses an iframe in a shadow tree and relies on a flex container to size it. It advises retaining the flex layout. This diagnostic is confined to a disposable app.
- The second diagnostic applies [`content-visibility: hidden`](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/content-visibility) so the browser can skip the contents while retaining the outer layout. The test verifies the computed property on the host. It cannot prove which resources Chromium evicted internally.

The scripts never change the installed app, ordinary tab settings, display scale, renderer limits or Liquid Glass quality. They leave the native window, spare guests and fallback surfaces alone. The driver requires every secondary page to remain attached to its original shell.

## Method

The standalone test opens nine Gardens, four local PDF viewers, two Terminals, Plan, Settings and nine local sites. Nine tabs have explicit keep-loaded choices. All 26 pages must survive. The first Garden is the native controller. During setup, the driver checks the disposable window's ready guest pool before each secondary open. It observes existing preparation without changing the pool or waiting during timed returns. After opening every page the driver records each of the 25 other viewports and scrolls the nine test sites to a known nonzero position. The initial Windows sample precedes the intervention. The driver checks guest styles, viewport dimensions and site scroll positions at setup, after one minute of reading, after all revisits, a minute after switching and after window restoration. It also checks each of the 25 secondary pages on its own return.

Every run includes 50 alternating Garden selections with verified synthetic first clicks. Twenty separate marker probes check the first matching pixel in the shell and a click afterward. A probe can miss frames between samples. These are local input and pixel checks. They do not measure real pointer motion or Liquid Glass FPS. Measurements use hardware graphics and the same [standalone QA build](tab-events-2026-12-15.md) with its five restored chunks and shared tab listener. This build predates the empty-list optimizations and the on-demand timer for blank pages.

The [comparison](../../qa/electron/summarize-residency.mjs) matches the staged binaries, display, tab roles, protection, rendering mode, process membership, browser partition, focus release, prepared guest count and number of hidden guests at each observation. It reports viewport and scroll failures separately from memory. Even a qualifying short run cannot unlock the doubled first-click allowance. That requires the complete 15-minute, 30-minute and revisit comparison.

### Why the setup checks matter

The first diagnostic expected every secondary page to have a guest element. It stopped before collecting any layout results. A follow-up control showed that two of nine test sites had used native fallback views. In an early collapse run all 25 secondary pages had guest elements. A second control also had 25, but the browser panel was still initializing at the loaded checkpoint. That launch saw an 18-second first open and a busy scratch drive. Even a 450 ms pause before opening each test site left one Garden and one site in native views in another control. These pilots do not form a comparable pair. A hidden CSS rule cannot affect a page in a different kind of view.

The final driver requires an available app guest and, for sites, a browser guest before opening each tab. The [fixture controller](../../qa/electron/residency-controller.ts) only accepts a staged local test profile. The [report](../../qa/electron/summarize-residency.mjs) rejects unverified setup, missing documents, lost GPU accounting and differences in hidden guest counts or renderer roles. The viewport and scroll results remain visible even if a policy performs poorly.

## Repeat the test

Follow the [shared callback setup](tab-events-2026-12-15.md#repeating-the-comparison) using `BREADBOARD_QA_SHARE_TAB_EVENTS=1` and `BREADBOARD_QA_CHROMIUM_PRESSURE=limit-control` throughout. Leave `BREADBOARD_QA_IDLE_WORK` and `BREADBOARD_QA_ALLOCATOR_CACHE` unset. Set `BREADBOARD_QA_GUEST_LAYOUT` to `skip`, `control` and `collapse` in successive launches. Pass the control report first in each comparison.
