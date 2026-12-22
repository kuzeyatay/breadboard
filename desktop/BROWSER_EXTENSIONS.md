# Chrome extensions in Breadboard

Open an extension's Chrome Web Store listing in a regular Breadboard browser tab. Choose **Add to Breadboard**, review the requested access and select **Add extension**. For a local extension, choose **Extensions → Manage extensions → Load unpacked** and select the folder containing `manifest.json`.

Open an ordinary website and choose an extension from **Extensions**. The menu shows any assigned action shortcut. Use the three dots beside an extension for settings, reload or removal. Extensions that work entirely through content scripts may have no toolbar action.

## What stays in Breadboard

Breadboard loads extensions in its existing [Electron and Chromium runtime](https://www.electronjs.org/docs/latest/api/extensions/). It doesn't launch Google Chrome or add a background browser window to the taskbar. Popups and side panels appear inside the browser window. Startup workers can open a welcome tab in the background. Opening a new window, showing a panel and starting interactive sign-in require a user action.

An extension can still change a website, start a download or show a notification when its permissions allow it. Breadboard keeps installation and permission prompts visible. If an extension starts a silent web sign-in, its hidden document never attaches to a window. An interactive web sign-in opens a temporary tab and returns the result to that extension. If you type a new address there, Breadboard cancels sign-in and keeps the tab.

For example, after installing [ChatGPT](https://chromewebstore.google.com/detail/chatgpt/hehggadaopoacecdllhhajmbjkdcmajg), choose **Extensions → ChatGPT** or press **Ctrl+Shift+.** on Windows. You can also select text on a website and choose **Ask ChatGPT** from the context menu. **Continue to ChatGPT** opens sign-in in a regular tab.

## Compatibility

Chromium runs extension workers, content scripts, extension messaging and network rules. Breadboard connects those features to its own tabs, tab groups, windows, keyboard shortcuts, menus, navigation events, downloads, notifications, settings and side panels. The [shared API list](src/shared/extension-api.ts) and [host](src/main/browser-extension-host.ts) apply to every package. A successful install doesn't guarantee every Chrome feature will work.

- The host exposes regular browser tabs. Private profiles, automation tabs, temporary sign-in tabs and Breadboard's own application views are excluded. Granting access to the active tab applies to the selected extension and site. Temporary script access is limited to the main frame. A toolbar click can transfer user activation to one script in the clicked document. Later page events do not inherit that click.
- Extensions can request optional permissions and site access declared in their manifest. Breadboard asks before granting supported requests. Chromium controls its native permissions. Cookies require access to the site as well as the cookies permission.
- History queries use Breadboard's stored visits. Bookmarks use the current account's bookmarks bar. Changes to the bar need approval. Nested bookmark folders and Google account sync are unavailable.
- A download can suggest a filename inside the configured downloads folder. Breadboard respects save prompts. Extensions need approval to show files in their folder, clear download entries or open PDFs in Breadboard.
- Page debugging requires approval for the selected site. Choose **Stop page control** in the extension's menu to disconnect. The host limits commands to page operations and disconnects on a change of origin. Native messaging helpers, unrestricted debugging and Chrome account services are unavailable.
- When Chromium rejects `storage.sync`, settings stay local to the extension. Breadboard may prepare a private copy to add a storage adapter to isolated content scripts. It reuses unchanged store copies and reads unpacked folders again on reload. Store and manifest-keyed extensions retain their IDs. An unpacked extension without a manifest key can receive a new ID when first loaded from the prepared path. Its source folder stays untouched.

## Verification

Run the following from the `desktop` directory with the desktop and dashboard dependencies installed.

```powershell
npm.cmd run build
npm.cmd run test:build
node --test --test-concurrency=1 dist-tests/tests/browser-extensions.test.js dist-tests/tests/browser-extension-host.test.js dist-tests/tests/extension-contexts.test.js dist-tests/tests/google-pip-extension-integration.test.js
```

The tests use disposable profiles. They cover signed package verification, install consent, page pixels and window visibility during installation, worker suspension and restart, extension messaging, permissions, web sign-in, browser actions, panels, downloads, navigation and the Google Picture-in-Picture fixture. No personal account is needed.
