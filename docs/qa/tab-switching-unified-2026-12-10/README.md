# One window renderer — 10 December 2026

Each window is now drawn through its shell renderer, the way VS Code and Codex
draw theirs. Tab pages and websites are `<webview>` guests inside the shell
(separate processes, composited into the shell's own frame) instead of native
`WebContentsView`s stacked by the main process. Default on;
`BREADBOARD_UNIFIED_RENDERER=0` restores the native view stack.

## How it works

- `desktop/src/main/unified-surfaces.ts` stands in for the window's native view
  tree. The tab manager keeps its whole model (attach, raise, bounds, hide);
  the stand-in applies it to the shell's DOM, one coalesced frame per turn.
- Guests are pre-warmed in a small pool (2 app, 1 website) so a tab still gets
  a WebContents synchronously. With none ready, a native view is used beneath
  the shell; idle native pages (including the window's first page) move into
  the shell later, under the same rules as idle unloading.
- `desktop/src/window-shell/surfaces.ts` mirrors frames into the DOM. Guests are
  never re-parented or removed while their tab lives (both destroy the page).
- A pressed tab whose pages are resident guests is brought forward by the shell
  itself in the same frame as the strip (`TabManager.instantTabs`); the main
  process confirms it, or the shell puts its last frame back.

Comparable designs read: Codex desktop (`webviewTag` in its primary renderer,
`<webview>` panes kept mounted and hidden, a pre-warmed pool) and VS Code
(`OverlayWebview`: webviews mounted once at the top and positioned over their
slot, `visibility: hidden` when not shown, recreated when moving windows).

## Electron 43 behaviours this depends on (found by spikes)

- `will-attach-webview` must set the session and popup policy through
  `webPreferences` (`partition`, `disablePopups: false`), not `params`.
- `getWebContentsId()` needs the guest's `dom-ready`: spares load about:blank.
- An unanswered `ipcRenderer.sendSync` hangs a guest; spares answer the
  browser preload's synchronous questions until claimed.
- Electron pins a guest's `document.visibilityState` to the window
  (electron#9178). Chromium does hide and throttle an unrendered guest; the
  main process sends each guest its real visibility (internal message).
- A resize that lands while a guest swaps renderer processes, or while it is
  hidden, can be lost. Spares are warmed at page size; sizes are re-sent after
  each committed navigation and checked (and repaired) after resizes/reveals.
- Electron's `setBackgroundThrottling(false)` force-shows a widget; frame leases
  skip guests (they draw whenever shown).
- A guest cannot move to another window (Electron refuses to adopt it). Moving
  a tab between windows, or window recovery, reloads its page in place.
- Guests are CDP targets of type `webview`; AI-driven website tabs stay native
  so agents that look for `page` targets still find them.

## Physical measurement

`node desktop/scripts/benchmark-tab-switching.mjs <out> --modes=unified,candidate`
(OS mouse input, screen pixel readback; 40 switches between two resident tabs
per population; Electron 43.8.10, display scale 125%).

| Tabs | Mode | Visible p50/p95 ms | Strip–page desync p95 ms | Same frame | Unexpected pixels | Working set MiB |
|---:|---|---|---:|---:|---:|---:|
| 5 | native shell | 85.0 / 100.7 | 33.5 | 23/40 | 0 | 1435 |
| 5 | unified | 85.2 / 102.7 | 0.0 | 40/40 | 0 | 1860 |
| 15 | native shell | 98.4 / 116.4 | 35.5 | 28/40 | 0 | 2601 |
| 15 | unified | 86.0 / 102.1 | 0.0 | 39/40 | 0 | 3215 |
| 30 | native shell | 99.4 / 119.5 | 35.3 | 27/40 | 0 | 4257 |
| 30 | unified | 99.5 / 133.7 | 0.0 | 38/40 | 0 | 4777 |

The strip and the page now change in the same frame (117 of 120 switches,
against 78). Click-to-visible latency is unchanged: it is dominated by OS input,
composition and the probe. The pool and guests cost roughly 400–520 MiB more.
Pages are fixtures; the user's own heavy pages were not measured.

## Known limitations

- Moving a tab to another window, a main-window swap, or a crash of the shell
  renderer reloads affected pages (they keep their place and address).
- Native fallbacks (private tabs, adopted popups, AI-driven sites, a pool miss)
  sit beneath the shell; a split pair mixing a native and a guest pane cannot
  take input in the native pane while the guest is on screen. An AI-driven
  website shows without the browser rail.
- `notification-visibility`, `tab-shell`, `tab-frame-readiness` and
  `local-link-tabs` fail on master in both modes.
