import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const layout = fs.readFileSync(new URL("../src/app/layout.tsx", import.meta.url), "utf8");
const titleBar = fs.readFileSync(
  new URL("../src/app/components/desktop-title-bar.tsx", import.meta.url),
  "utf8",
);
const globals = fs.readFileSync(new URL("../src/app/globals.css", import.meta.url), "utf8");
const navbar = fs.readFileSync(
  new URL("../src/app/components/navbar.tsx", import.meta.url),
  "utf8",
);
const dashboardPage = fs.readFileSync(
  new URL("../src/app/dashboard/page.tsx", import.meta.url),
  "utf8",
);
const dashboardClient = fs.readFileSync(
  new URL("../src/app/dashboard/dashboard-client.tsx", import.meta.url),
  "utf8",
);
const planClient = fs.readFileSync(
  new URL("../src/app/plan/plan-client.tsx", import.meta.url),
  "utf8",
);
const calendarClient = fs.readFileSync(
  new URL("../src/app/plan/calendar/calendar-client.tsx", import.meta.url),
  "utf8",
);

test("the root layout includes desktop-only tab chrome without duplicate branding", () => {
  assert.match(layout, /<DesktopTitleBar\s*\/>/);
  assert.match(titleBar, /"breadboardDesktop" in window/);
  assert.match(titleBar, /aria-label="Window controls"/);
  assert.match(titleBar, /tabs\?\.enabled \? <TabStrip state=\{tabs\} \/> : null/);
  // Browser tabs carry favicons. The caption must not repeat the application
  // logo or wordmark already shown in the navbar below it.
  assert.doesNotMatch(titleBar, /breadboard-logo|src=["']\/logo\.png["']/);
  assert.doesNotMatch(titleBar, />\s*breadboard\s*</i);
});

test("the desktop chrome flag is set before the first paint, not after hydration", () => {
  // The native caption buttons are painted by the window from the moment it
  // loads. If the attribute that reserves room for them waited for a client
  // effect, every refresh shoved the whole page down a row a few frames in.
  assert.match(
    layout,
    /const desktopChromeScript = `try\{if\("breadboardDesktop" in window\)document\.documentElement\.dataset\.breadboardDesktop="true"\}catch\{\}`/,
  );
  assert.match(
    layout,
    /<head>[\s\S]*dangerouslySetInnerHTML=\{\{ __html: desktopChromeScript \}\}[\s\S]*<\/head>/,
  );
  // The client component may keep a fallback, but it must not undo or re-apply
  // what the head script already established.
  assert.match(
    titleBar,
    /dataset\.breadboardDesktop === "true"\) return/,
  );
});

test("desktop chrome reserves space and exposes a draggable title area", () => {
  assert.match(globals, /--breadboard-titlebar-height:\s*32px/);
  assert.match(globals, /background:\s*var\(--paper-surface\)/);
  assert.doesNotMatch(
    globals.match(/html\[data-breadboard-desktop="true"\] \.desktop-title-bar \{[\s\S]*?\n\}/)?.[0] ?? "",
    /border-bottom/,
  );
  assert.match(globals, /-webkit-app-region:\s*drag/);
  assert.match(globals, /calc\(100vh - var\(--breadboard-titlebar-height\)\)/);
});

test("Garden flower toolbars match the Electron caption surface", () => {
  assert.match(
    globals,
    /\.bb-neu-toolbar\.breadboard-flower-navbar\s*\{\s*background:\s*var\(--paper-surface\)/,
  );
  assert.match(globals, /:root\s*\{[^}]*--paper-surface:\s*#faf7ef/);
  assert.match(globals, /:root\[data-theme="dark"\]\s*\{[^}]*--paper-surface:\s*#181d1a/);
  assert.match(
    globals,
    /html\[data-theme="dark"\] \.bb-neu-toolbar\s*\{\s*background:\s*var\(--paper-surface\)/,
  );
});

test("every top-level flower navbar keeps the dashboard measure and animation", () => {
  assert.match(globals, /--breadboard-navbar-height:\s*69px/);
  assert.match(
    globals,
    /\.breadboard-flower-navbar\s*\{[\s\S]*?min-height:\s*var\(--breadboard-navbar-height\)/,
  );
  assert.match(
    planClient,
    /breadboard-flower-navbar[\s\S]*?<NavbarFlowerWind showFlowers=\{showNavbarFlowers\}\s*\/>/,
  );
  assert.match(
    calendarClient,
    /!embedded && <NavbarFlowerWind showFlowers=\{showNavbarFlowers\}\s*\/>/,
  );
});

test("the application navbar keeps its compact layout and current destinations", () => {
  assert.match(navbar, /<NavbarFlowerWind showFlowers=\{showFlowers\}\s*\/>/);
  assert.match(navbar, /<nav className="[^"]*flex items-center justify-between px-6 py-2\.5\b/);
  assert.match(navbar, /<NavigationLink\b[^>]*\bnewTab\b[^>]*label="Terminal"[^>]*href="\/new-tab"[^>]*aria-label="Go to Terminal"/);
  assert.doesNotMatch(navbar, /\{actions\}|actions\?: ReactNode/);
  // The compact Settings icon carries its own accessible name.
  assert.match(navbar, /aria-label="Settings"[\s\S]*?<Settings aria-hidden="true"/);
  assert.match(navbar, /<NavigationLink\b[^>]*\bnewTab\b[^>]*label="Settings"[^>]*href="\/settings"/);
  assert.doesNotMatch(navbar, />\s*Sign out\s*</);
  assert.doesNotMatch(navbar, /knowledge garden/i);
  assert.doesNotMatch(navbar, /workspaceRail|accountTrigger|Local workspace/);
  assert.doesNotMatch(dashboardPage, /initialChatmockTarget|CHATMOCK_TARGET_COOKIE/);
  assert.doesNotMatch(dashboardClient, /ChatmockTargetSwitch|initialChatmockTarget/);
});
