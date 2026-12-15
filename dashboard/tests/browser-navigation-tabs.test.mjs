import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (relative) => fs.readFileSync(new URL(relative, import.meta.url), "utf8");

const titleBar = read("../src/app/components/desktop-title-bar.tsx");
const linkMenu = read("../src/app/components/link-context-menu.tsx");
const documentMenu = read("../src/app/components/document-context-menu.tsx");
const bridge = read("../src/lib/desktop-browser-tabs.ts");
const tabManager = read("../../desktop/src/main/tab-manager.ts");
const globals = read("../src/app/globals.css");
const profile = read("../src/app/profile/profile-client.tsx");
const buzzLayout = read("../src/app/buzz/layout.tsx");

test("a right-click offers a new tab and a new window, and no longer copies the link", () => {
  assert.match(linkMenu, /export function OpenInNewTabItem/);
  assert.match(linkMenu, /export function OpenInNewWindowItem/);
  assert.match(linkMenu, /children = "Open in new tab"/);
  assert.match(linkMenu, /children = "Open in new window"/);
  assert.doesNotMatch(linkMenu, /CopyLinkItem|Copy link|clipboard/);
  // The default menu lists the tab first, then the window, as a browser does.
  assert.match(linkMenu, /<OpenInNewTabItem href=\{href\} \/>\s*<OpenInNewWindowItem href=\{href\} \/>/);
  // "Open in new window" keeps its explicit contract: a real `target="_blank"`
  // anchor the desktop shell turns into a window of its own.
  assert.match(
    linkMenu,
    /export function OpenInNewWindowItem[\s\S]*?target="_blank"[\s\S]*?rel="noopener noreferrer"/,
  );
  assert.match(documentMenu, /Open PDF in new tab/);
  assert.match(documentMenu, /Open PDF in new window/);
  assert.doesNotMatch(documentMenu, /CopyLinkItem/);
});

test("the right-click menu opens without locking or aria-hiding the whole page", () => {
  // Radix's modal menus walk the document to hide everything else and lock
  // scrolling on open; on the dashboard that is a visible pause before a
  // two-row menu.
  assert.match(linkMenu, /<ContextMenuPrimitive\.Root modal=\{false\}>/);
});

test("in the desktop app a new tab is asked of the shell, and is not offered with the switch off", () => {
  assert.match(linkMenu, /useDesktopTabsEnabled\(\)/);
  assert.match(linkMenu, /if \(inDesktop && !desktopTabs\) return null;/);
  assert.match(linkMenu, /openInDesktopTab\(href, \{ background: true \}\)/);
  assert.match(bridge, /type: "open", url, background: options\.background === true/);
});

test("the desktop tab store recovers when preload or its first state read arrives late", () => {
  assert.match(bridge, /scheduleBridgeRetry\(\)/);
  assert.match(bridge, /retryAttempts >= 28/);
  assert.match(bridge, /connectDesktopTabsBridge\(\)/);
  assert.match(bridge, /pushedStateRevision === revisionBeforeRead/);
  assert.match(bridge, /export async function refreshDesktopTabsState/);
});

test("browser navigation coalesces its optimistic state with Chromium's loading event", () => {
  assert.match(tabManager, /const loadingChanged = !tab\.loading/);
  // Chromium's echo of an address-bar navigation publishes nothing new, so only a real change broadcasts.
  assert.match(tabManager, /if \(loadingChanged\) this\.broadcast\(owner\)/);
});

test("the caption strip draws the window's tabs and stays the drag handle", () => {
  assert.match(titleBar, /useDesktopTabs\(\)/);
  assert.match(titleBar, /tabs\?\.enabled \? <TabStrip state=\{tabs\} \/> : null/);
  assert.match(titleBar, /role="tablist"/);
  assert.match(titleBar, /aria-label="New tab"/);
  assert.match(titleBar, /type: "activate", id: tab\.id/);
  assert.match(titleBar, /type: "close", id: tab\.id/);
  assert.match(titleBar, /type: "move", id: tab\.id, index: drag\.target/);
  assert.match(titleBar, /const dragRef = useRef<DragState \| null>\(null\)/);
  const press = titleBar.slice(titleBar.indexOf("function onTabPointerDown"), titleBar.indexOf("function measureDrag"));
  assert.match(press, /dragRef\.current = \{[\s\S]*?type: "activate", id: tab\.id/);
  // Only the tabs and their buttons opt out of the window drag region.
  assert.match(globals, /\.bb-tab \{[\s\S]*?-webkit-app-region: no-drag/);
  assert.match(globals, /\.bb-tab-anchor,\s*\.bb-tab-close,\s*\.bb-tab-new \{[\s\S]*?-webkit-app-region: no-drag/);
  // The strip stops where Electron paints the native caption buttons.
  assert.match(globals, /max-width: env\(titlebar-area-width, calc\(100% - 140px\)\)/);
  // Voice mode owns the whole window; the strip hides under it.
  assert.match(globals, /html\[data-voice-stage="open"\] \.bb-tabstrip \{\s*display: none;/);
});

test("the Profile page carries the browser navigation switch, on by default, desktop only", () => {
  assert.match(profile, /function BrowserNavigationPanel\(\)/);
  assert.match(profile, /<Card title="Browser navigation"/);
  assert.match(profile, /<BrowserNavigationPanel \/>/);
  assert.match(profile, /const \[enabled, setEnabled\] = useState\(true\);[\s\S]*?browserNavigationControl\(\)/);
  // Absent, not disabled, where there is no shell to hold the tabs.
  assert.match(
    profile,
    /function BrowserNavigationPanel\(\)[\s\S]*?if \(!control\) return null;/,
  );
  assert.match(bridge, /export function browserNavigationControl\(\)/);
});

test("a tab is named after the place it shows, not the product", async () => {
  const { tabLabel, describeTabUrl } = await import("../src/lib/desktop-browser-tabs.ts");
  const at = (path) => `http://127.0.0.1:3000${path}`;
  assert.equal(tabLabel("breadboard", at("/dashboard")), "Terminal");
  assert.equal(tabLabel("", at("/dashboard?theme=light")), "Terminal");
  assert.equal(tabLabel("breadboard", at("/")), "Terminal");
  assert.equal(describeTabUrl(at("/dashboard?terminalChat=abc")).kind, "new");
  assert.equal(tabLabel("Plan — breadboard", at("/plan")), "Plan");
  assert.equal(tabLabel("Profile — breadboard", at("/profile")), "Settings");
  assert.equal(tabLabel("Organization — breadboard", at("/buzz")), "Organization");
  assert.equal(tabLabel("breadboard", at("/buzz")), "Organization");
  assert.equal(tabLabel("breadboard", at("/gardens/breadboard-dev")), "Breadboard dev");
  assert.equal(tabLabel("breadboard", at("/garden/electronic-circuits")), "Electronic circuits");
  // Ctrl+T opens the combined home, which is the Terminal.
  assert.equal(tabLabel("breadboard", at("/new-tab")), "Terminal");
  assert.equal(tabLabel("Quantum notes", at("/gardens/quantum")), "Quantum notes");
  assert.equal(describeTabUrl(at("/gardens/quantum")).kind, "workspace");
  assert.equal(describeTabUrl(at("/garden/quantum")).kind, "lessons");
  assert.equal(describeTabUrl(at("/plan")).kind, "plan");
  assert.equal(describeTabUrl(at("/pdf?src=%2Fapi%2Ffiles%2Fnotes.pdf")).kind, "pdf");
  assert.equal(tabLabel("notes.pdf", at("/pdf?src=%2Fapi%2Ffiles%2Fnotes.pdf")), "notes.pdf");
  assert.equal(describeTabUrl("not a url").label, "Terminal");
});

test("Settings names both current and legacy desktop tabs consistently", async () => {
  const { tabLabel, describeTabUrl } = await import("../src/lib/desktop-browser-tabs.ts");
  for (const route of ["/settings", "/profile"]) {
    const url = `http://127.0.0.1:3000${route}`;
    assert.equal(describeTabUrl(url).label, "Settings");
    assert.equal(tabLabel("breadboard", url), "Settings");
    assert.equal(tabLabel("Profile — breadboard", url), "Settings");
    assert.equal(tabLabel("Settings — breadboard", url), "Settings");
  }
});

test("the Organization page publishes the same name to the desktop tab", () => {
  assert.match(buzzLayout, /title: "Organization — breadboard"/);
  assert.doesNotMatch(buzzLayout, /title: "Chat — breadboard"/);
});

test("Ctrl+T opens on the places there are to go, not on a copy of the page", () => {
  const lifecycle = fs.readFileSync(
    new URL("../../desktop/src/main/app-lifecycle.ts", import.meta.url),
    "utf8",
  );
  assert.match(lifecycle, /setNewTabUrl\(new URL\("\/new-tab", ready\.dashboardUrl\)/);
  assert.match(
    lifecycle,
    /showDashboard\([\s\S]*?dashboardUrl,[\s\S]*?new URL\("\/new-tab", dashboardUrl\)\.toString\(\)/,
    "Breadboard itself opens on the same New tab destination as Ctrl+T",
  );
  assert.match(lifecycle, /setBrowserUrl\(new URL\(BROWSER_TAB_PATH, ready\.dashboardUrl\)/);
  assert.match(tabManager, /net\.fetch\(url, \{ redirect: "manual", signal: AbortSignal\.timeout\([\d_]+\) \}\)/);
  // /new-tab is the combined home (the Terminal) since 11-06: its places are the launcher's links and its search.
  const page = read("../src/app/new-tab/page.tsx");
  assert.match(page, /title: "Terminal — breadboard"/);
  assert.match(page, /<DashboardPageShell combinedHome/);
  assert.match(read("../src/app/dashboard/dashboard-page-shell.tsx"), /getClusters\(userId\)/);
  const launcher = read("../src/app/new-tab/combined-home-launcher.tsx");
  for (const href of ['"/plan"', '"/buzz"']) {
    assert.ok(launcher.includes(href), `the home offers ${href}`);
  }
  assert.match(read("../src/app/dashboard/dashboard-client.tsx"), /<CombinedHomeLauncher [^\n]*<TerminalBrowserControls /);
  assert.match(read("../src/app/new-tab/terminal-browser-controls.tsx"), /href="\/settings" label="Settings"/);
  assert.match(read("../src/app/new-tab/new-tab-search.tsx"), /href: `\/gardens\/\$\{encodeURIComponent\(garden\.slug\)\}`/);
  assert.match(
    tabManager,
    /command\.replaceCurrent[\s\S]*?tab\.id === host\.activeId && existingContents\(tab\) === sender,[\s\S]*?if \(command\.replaceCurrent && !current\) return false/,
    "only the active calling tab can ask to be replaced",
  );
  assert.match(
    tabManager,
    /host\.tabs\.splice\(replaceIndex, 1, tab\)/,
    "the browser takes the current slot instead of adding a slot",
  );
});

test("a new tab greets the user with a stable, randomly selected addressee", () => {
  const page = read("../src/app/dashboard/dashboard-page-shell.tsx");
  const client = read("../src/app/new-tab/combined-home-launcher.tsx");
  const greeting = read("../src/app/new-tab/new-tab-greeting.tsx");

  assert.match(page, /pickNewTabAddressee/);
  assert.match(client, /useNewTabAddressee\(data\.addressee, data\.greetingOwnerKey\)/);
  assert.match(client, /<NewTabGreeting addressee=\{addressee\}/);
  assert.match(greeting, /const PREFIX = "Where to, "/);
  assert.match(greeting, /useGreetingTypewriter\(target, target, /);
});

test("the app New tab shares the Browser home quote and dock", () => {
  const page = read("../src/app/dashboard/dashboard-page-shell.tsx");
  const client = read("../src/app/new-tab/combined-home-launcher.tsx");
  const accessories = read("../src/app/browser/browser-home-accessories.tsx");

  assert.match(client, /<BrowserHomeAccessories ownerKey=\{data\.widgetOwnerKey\}/);
  assert.match(page, /const ownerKey = \(userEmail \|\| String\(userId\)\)\.trim\(\)\.toLowerCase\(\)/);
  assert.match(page, /widgetOwnerKey: ownerKey,/);
  assert.match(page, /<TerminalBrowserSurface ownerKey=\{ownerKey\}/);
  assert.match(accessories, /<BrowserDailyQuote ownerKey=\{ownerKey\}/);
  assert.match(accessories, /<BrowserDock [^>]*setPanelOpen=/);
});

test("the dock's Spotify Connect starts sign-in directly instead of opening Settings", () => {
  const widgets = read("../src/app/browser/browser-home-widgets.tsx");
  const accessories = read("../src/app/browser/browser-home-accessories.tsx");

  assert.match(widgets, /fetch\("\/api\/hermes\/connections\/spotify", \{ method: "POST" \}\)/);
  assert.match(widgets, /openAuthorizationUrl\(popup, payload\.authorizationUrl\)/);
  assert.match(widgets, /className="browser-spotify-connect"[^>]*onClick=\{\(\) => void connectSpotify\(\)\}/);
  assert.doesNotMatch(accessories, /initialTab="connections"/);
});
