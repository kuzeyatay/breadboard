# Terminal graphics memory and frame times

14 December 2026 · Electron 43.8.10 · hardware WebGL2 · 60 Hz · AC power

**Omit the depth buffer on the Terminal wallpaper and Liquid Glass lens.** Both draw flat content. The [wallpaper](../../dashboard/src/app/components/ambient-canvas.tsx) and [lens](../../dashboard/src/vendor/liquid-glass/engine.ts) keep the same shaders, sampling, resolution, refresh schedule and hidden-work policy. The [rollback setting](../../dashboard/src/vendor/liquid-glass/README.md) restores the original context attributes on reload. This setting is enabled in source.

## Measured effects

The [checked comparison](graphics-depth-checked-2026-12-14.json) includes a warmup, five alternating pairs per theme and another five pairs per theme with the original depth setting in both runs. The runner verified both WebGL contexts at creation and again at the visible memory sample. All final wallpaper buffers measured 1,252 × 953 and all lens buffers 1,024 × 512 pixels. The [first run](graphics-depth-2026-12-14.json) logged dimensions only at creation. One pair had different initial lens sizes, so the checked comparison takes precedence.

| Median metric | Dark control | Dark default | Light control | Light default |
| --- | ---: | ---: | ---: | ---: |
| Presented FPS | 59.888 | 59.889 | 59.887 | 59.886 |
| Frame p95, ms | 17.175 | 17.167 | 17.111 | 17.049 |
| Frame p99, ms | 17.372 | 17.444 | 17.358 | 17.289 |
| Input proxy p95, ms | 33.052 | 32.997 | 33.024 | 33.021 |
| Missed refreshes, % | 0 | 0 | 0 | 0 |

Both themes passed the 5% frame tolerance. All 40 measured windows stopped scans, draws and uploads when minimized. On the separate browser checks the dock passed, the Terminal copied and uploaded all 12 sampled frames and the maximum channel difference at nine wallpaper points across the switch was zero in both configurations. These are within-run samples. They do not compare every pixel between builds or measure a physical click.

| Paired median change in private commit | Dark, MiB | Light, MiB |
| --- | ---: | ---: |
| GPU process | −12.05 | −12.11 |
| GPU + renderer | −9.94 | −12.32 |
| GPU + renderer with identical settings | −3.16 | +6.03 |

The combined figure fell in nine of ten pairs. The identical-settings light-theme pairs ranged from −30.7 to +44.1 MiB. Process totals include unrelated allocations and driver caching, so there is considerable uncertainty in the saving. This is one visible Terminal. Do not extrapolate its figures to other tabs, dedicated GPU memory or the 26-tab process tree. High-refresh displays and physical input remain unverified.

The [later device-policy check](renderer-pressure-2026-12-14.md#liquid-glass-under-the-low-memory-device-setting) kept depth off in both arms. It used separate Electron launches and verified all 256 values in each channel of a synthetic color ramp.

## Reproduction

Run from the repository root with new output paths. The traces exercise a unified Electron guest. Memory is sampled after the motion sweep and before hiding.

```powershell
node dashboard/scripts/glass/run.mjs dashboard/.tmp/depth-new.json --unified --warmup --depth-trial --strict
node dashboard/scripts/glass/run.mjs dashboard/.tmp/depth-identical-new.json --unified --warmup --depth-trial --strict --control-only
node --test --test-concurrency=1 dashboard/tests/terminal-glass-motion-ui.test.mjs dashboard/tests/browser-dock-glass-ui.test.mjs
$env:BREADBOARD_GLASS_NO_DEPTH='0'
node --test dashboard/tests/terminal-glass-motion-ui.test.mjs
```
