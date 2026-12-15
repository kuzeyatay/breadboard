# Protect browser saves and printing during idle checks

15 December 2026 · Windows · Electron 43.8.10

The [tab manager](../../desktop/src/main/tab-manager.ts) now tracks open **Save Page As** and **Print** requests on their source website. The count includes the save dialog, the complete HTML write and the time until a print callback. The idle eligibility check runs before probing the page and again when the probe returns. If a print starts while the page is answering, that page stays loaded. A second request keeps it protected even after the first callback. Other sites using the same browser toolbar can still unload.

## Evidence

Before this change the two [regression cases](../../desktop/tests/tab-idle-check.test.ts) returned `true` for unload eligibility during printing and during the save dialog. Both now pass, together with the other 37 tab checks. They cover concurrent callbacks, cancellation, synchronous print failure, page closure and a failed save. The print callbacks are simulated. No print job was submitted.

The [Electron fixture](../../desktop/tests/fixtures/browser-page-output.cjs) served generated HTML on loopback. A hidden website passed the idle check, failed it during the native save and passed again after completion. The test read the saved file and verified its contents. The save path was supplied by the fixture. The first setup attempt checked eligibility while the page was still loading. Waiting for Electron's `did-stop-loading` before the initial check fixed the setup. All four subsequent runs passed in disposable profiles.

This protection is enabled in source. It changes eligibility only for active page operations. The test does not estimate a memory saving or cover third-party upload and download implementations.

## Reproduce

From the repository root on Windows, run the [native save test](../../desktop/tests/browser-page-output.test.ts) and idle checks after compiling the desktop tests.

```powershell
npm.cmd --prefix desktop run test:build
node --test --test-concurrency=1 desktop/dist-tests/tests/browser-page-output.test.js desktop/dist-tests/tests/tab-idle-check.test.js
```
