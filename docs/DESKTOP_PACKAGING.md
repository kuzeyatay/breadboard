# Breadboard Desktop Packaging (Windows x64)

## Build pipeline

**Disk space.** Budget for the staged resources, a second copy in
`win-unpacked`, the compressed application archive, and the final installer.
For scale, the 0.1.25 release contains about 5.8 GB of application files before
compression. The dashboard and Quartz build caches need additional space.
`makensis` reports `Error: can't write 67108864 bytes to output` if its
volume fills during packaging.

**OneDrive**: if the repository lives inside a OneDrive-synced folder, the
release output must not. `desktop/scripts/dist-win.mjs` therefore defaults the
output directory to `%LOCALAPPDATA%/breadboard-desktop-build/release`
(override with `BREADBOARD_DESKTOP_RELEASE_DIR`); building into the synced
folder fails with `ERR_ELECTRON_BUILDER_CANNOT_EXECUTE` because OneDrive holds
locks on freshly written files.

From the repository root (all steps also exist as `desktop:*` root scripts):

```bat
:: 0. lockfile validation / dependency install
npm ci --prefix dashboard
npm ci --prefix quartz
npm ci --prefix desktop
npm audit --prefix quartz --omit=dev

:: 1. dashboard production build (Next standalone into dashboard/.next-desktop)
npm run desktop:build:dashboard

:: 2. assemble bundled runtimes (Node, Bun, self-contained Python)
::    and stage service resources
npm run desktop:prepare

:: 3. compile the Electron shell + run its tests
npm run desktop:test

:: 4. sanity-check staged resources (fails on missing binaries / staged data)
npm run desktop:verify

:: 5. build the NSIS installer
npm run desktop:dist:win

:: 6. verify packaged resources, then install/smoke/restart/uninstall
npm run desktop:verify
npm run desktop:smoke:installed -- "%LOCALAPPDATA%\breadboard-desktop-build\release\Breadboard-Setup-0.1.0-x64.exe"
```

Output: `%LOCALAPPDATA%/breadboard-desktop-build/release/Breadboard-Setup-<version>-x64.exe`
(per-user NSIS installer; Start-menu + desktop shortcut; no admin required)
and `…/release/win-unpacked/` for direct inspection. Installs to
`%LOCALAPPDATA%/Programs/Breadboard`.

The installed smoke runner uses the real NSIS installer and installed entry
point. It launches from an evidence directory outside the checkout, passes an
isolated absolute user-data path, verifies the main window and packaged web
assets, registers/logs in, creates a garden, ingests Markdown, validates files
and database persistence across restart, checks fatal logs and child-process
cleanup, then runs the installed uninstaller. Evidence defaults to
`%LOCALAPPDATA%/breadboard-desktop-smoke/<timestamp>/`. If Breadboard was
already installed, the runner closes and removes that installation first,
preserves its normal `%APPDATA%` data, and reinstalls/relaunches Breadboard in
a `finally` path after the isolated smoke test.

For deeper Electron renderer and preload evidence against one already installed
or unpacked executable, use the env-gated Playwright `packaged` project. It
requires an explicit absolute `BREADBOARD_QA_PACKAGED_EXE`, uses a fresh
isolated profile, verifies `app.isPackaged` and production window hardening,
captures diagnostics/trace evidence, and proves its observed service ports and
owned process identities release after a normal close. It never installs,
uninstalls, discovers an executable, or kills unrelated processes. See
`qa/electron/README.md` for the command and the exact division of responsibility
with the installed smoke.

Keep at least 6 GB free for the installed smoke run itself. Every evidence
directory intentionally retains its isolated `user-data/Data` after uninstall
to prove the uninstall policy. After preserving the JSON and log evidence, old
`user-data` directories may be removed manually when repeated runs consume too
much disk space.

To re-pack only the installer from an existing `win-unpacked` (useful when
disk space is tight — the staged `build-resources` tree can be deleted first
and regenerated later with `npm run desktop:prepare`):

```bat
set "BREADBOARD_DESKTOP_RELEASE_DIR=<release>"
node desktop\scripts\dist-win.mjs --prepackaged "<release>\win-unpacked"
```

## Runtime packaging decisions

| Runtime | Decision | Rationale |
| --- | --- | --- |
| Node (dashboard, Quartz, Postiz coordinator) | Bundle the official `node.exe` (same version the repo is developed/tested with) under `resources/runtimes/node` | Keeps npm-prebuilt native modules (`better-sqlite3`, `bcrypt`) on the exact ABI they were installed for — no Electron-ABI rebuild, no ASAR-unpack complexity for service code. Services are plain resources, not ASAR members. |
| Python (Hermes) | Bundle CPython with the pinned Hermes package/source and launch its authenticated loopback `serve` command | Matches Hermes's native runtime and requires no first-launch package install. |
| Python (ChatMock) | CPython **embeddable distribution** matching the build machine's minor version, with ChatMock's pinned wheels installed into `Lib/site-packages` (`--only-binary=:all:`) | Deterministic; no dependency on the user's Python; controlled `sys.path` via `._pth` plus a relocation-safe `.pth` entry for the packaged ChatMock source. |
| ffmpeg / ffprobe / yt-dlp | Resolved from `desktop/resources/bin` when present and passed as absolute `FFMPEG_PATH`/`FFPROBE_PATH`/`YTDLP_PATH`; not bundled by default | These are only used by the optional video pipeline; when absent the dashboard reports the capability unavailable (existing behavior). Bundling an LGPL ffmpeg build is a drop-in later (place binaries in `desktop/resources/bin`). |
| Docker (Scriberr) | **Never required.** Optional compatibility mode, off by default | Scriberr is AGPL + has no native Windows binaries in this repo; transcription is an optional capability with an honest unavailable state. |
| Docker/Podman (Postiz) | **Never required at startup.** The coordinator is an on-demand Runtime V2 service started only when Socials Manager is opened; the window never waits for it. Compose assets are bundled, container images are pulled by the local engine | The desktop supervisor waits for the web app, bootstraps its local account, verifies the authenticated API, and writes all coordinator/Compose output to `postiz.log`. |

| OCR weights, ColPali/Humanizer/CAD Python environments, Voicebox server, Codex CLI, Claude Code, Resource2Skill reference frames | **Installed on first use**, never packaged. The managed-setup executor builds the environments from the shipped `pylock.packaged.toml` with uv and downloads the pinned weights/binary; `BREADBOARD_PACKAGE_DIET=1` (set by the installer job) skips staging them and `electron-builder.yml` filters them out of any full local staging | NSIS stores at most 2 GiB of packed data and silently truncates beyond it (run 43039676209 produced a 167 MB installer from a 10 GB payload); these five payloads are ~2 GiB packed. verify-package pins the first-use installer to the same receipts |

## electron-builder layout

- `app.asar` contains only the compiled desktop shell (`desktop/dist`).
- `resources/app-services/` — dashboard standalone tree, chatmock, hermes-agent,
  hermes-config, Postiz supervisor/Compose assets, quartz-template,
  scriberr compose file, shared assets.
- `resources/runtimes/` — node / bun / python.
- `resources/licenses/` — MIT/PSF notices for bundled components.
- NSIS: per-user (`perMachine: false`), `deleteAppDataOnUninstall: false`
  (uninstall never deletes user data), desktop + start-menu shortcuts.
- The Windows download is one offline installer. The release script uses solid
  7z compression at level 5. Setup expands the payload into a temporary folder
  on the installation volume, then moves its top-level entries into place.
  The desktop npm postinstall applies the embedded-package hook to the pinned
  electron-builder template. Revisit that hook if enabling differential updates.
- Setup uses the standalone 7-Zip extractor, copyright Igor Pavlov, licensed
  under the GNU LGPL. [7-Zip source and license](https://www.7-zip.org/).

## Native modules

`better-sqlite3` and `bcrypt` ship inside the dashboard standalone
`node_modules` and run under the bundled Node (same ABI). They are **not**
inside the ASAR. `desktop/scripts/verify-package.mjs` fails the build when
either `.node` binary is missing from staged or packaged output, and the
packaged smoke test exercises them (login + DB writes).

## Guard rails

- `prepare-app-resources.mjs` refuses to stage any `*.db` or non-example
  `.env*` file and dereferences symlinks (Windows-safe).
- `verify-package.mjs` re-checks both `build-resources/` and
  `release/win-unpacked/resources/`, including a real ChatMock import with the
  bundled Python executable.
- The dashboard build excludes data/secrets from output tracing
  (`next.config.ts` `dataTraceExcludes`); staging filters are the second line
  of defense.

## Signing and versioning

`desktop/package.json` is the package version authority and drives the
installer filename, Electron app version, and provisioned workspace refresh.
The current build is intentionally unsigned because no certificate is stored
in the checkout. Windows resource editing remains enabled so the executable
still receives the Breadboard icon and product metadata.
To sign a release, provide a trusted certificate through the selected signing
provider (`WIN_CSC_LINK`/`WIN_CSC_KEY_PASSWORD` for certificate-based signing,
or an Azure Trusted Signing configuration), then verify
`Get-AuthenticodeSignature` reports `Valid` for both the installer and
installed executable.

## Known limitations

- Installer generation and installed automation support Windows x64 only.
- Unsigned builds trigger SmartScreen and must not be called externally production-ready.
- Scriberr, ffmpeg, ffprobe, and yt-dlp remain optional capabilities and are not bundled by default.
- The installed smoke runner temporarily replaces the current per-user installation; it preserves normal user data and restores the generated build afterward.
