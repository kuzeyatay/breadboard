# Windows Ctrl+Shift dictation checks

The isolated check uses the desktop build, the production dictation page and a disposable Windows text field. It calls the native keyboard hook with Ctrl and Shift events and plays a generated sentence into Chromium's test microphone. It leaves the running Breadboard app and physical microphone alone. Keep the verification window in front while it runs. The test stops if another field takes focus.

## Live results

The [three live runs](isolated-openai-results.json) used the same generated sentence on the native ChatGPT subscription connection. Each run opened and closed one session. All words were present and no run submitted the text. Capitalization and punctuation varied.

| Version tested | Shortcut to recording | Release to complete text |
| --- | ---: | ---: |
| First isolated run | 599 ms | 4,642 ms |
| Local codec preparation, faster audio catch-up and single edit | 782 ms | 3,648 ms |
| Final build with shared meter and shorter account setup | 610 ms | 1,948 ms |

These are individual measurements on one Windows machine. Network and machine load varied. The first run already included shortcut recovery and local buffering. In the final run the shortcut host dispatched the hold at 189 ms, local capture began at 610 ms and OpenAI was ready at 2,900 ms. Audio recorded during that gap reached the provider after it connected.

## Reproduce from the checkout

From `desktop` on Windows, build the local helper and run two offline holds.

```powershell
npm.cmd run build
npm.cmd run test:build
$env:BREADBOARD_DICTATION_REPEATS = '2'
node scripts/verify-system-dictation.mjs --isolated
```

The offline check verifies the recording and supplies a fixed text response. The second hold verifies selection replacement, one Windows edit, and Undo. Both check that the other field stays untouched and Enter is never pressed.

To test actual recognition, use the following command only when a short metered OpenAI session is intended.

```powershell
node scripts/verify-system-dictation.mjs --isolated --live-chatgpt
```

The live check permits one native ChatGPT subscription session. It boots a private ChatMock bridge, uses the real speech routes with test settings and the Cove voice, and waits for session closure. The default login is the checkout's Hot/Lean primary profile in `.runtime/codex-desktop`. A packaged installation has a separate profile. For a different intended account, set `CHATMOCK_AUTH_FILE` to its absolute auth file path. The test treats that reference as read-only and requires a current sign-in.

The script writes results here unless `BREADBOARD_DICTATION_QA_DIR` is set. Check the latest `last-run.json` before using a `passed.json` receipt retained from an older run. Shortcut-to-capture includes the chord recognition delay and opening the generated audio input. Release-to-insertion ends when the full transcript is visible in the field. The test does not measure physical microphone latency.

## Resilience without subscription use

Run from `dashboard` with Edge and Playwright installed.

```powershell
$env:BREADBOARD_DICTATION_SOAK = '1'
node --test --test-concurrency=1 tests/idle-voice-ui.test.mjs tests/dictation-live-ui.test.mjs
```

These checks use a local WebRTC peer and synthetic tones. They cover nine simulated idle hours, a hold longer than two minutes, late final words, a mid-speech disconnect, backup replay, cancelled setup and rejected login. No external transcription service is used.
