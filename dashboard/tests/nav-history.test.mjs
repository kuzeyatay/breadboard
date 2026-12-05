import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  backLabelFor,
  consumeBackTo,
  recordVisit,
  resolveBackHref,
  subscribeToTrail,
  withProfileReturnTo,
} from "../src/lib/nav-history.ts";

const ORIGIN = "http://localhost:3000";

function installWindow() {
  const store = new Map();
  globalThis.window = {
    location: { origin: ORIGIN },
    sessionStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
  };
  return store;
}

function trail(...hrefs) {
  installWindow();
  for (const href of hrefs) recordVisit(href);
}

test("back returns to the page the user actually came from", () => {
  trail("/dashboard", "/garden/plants");
  assert.equal(resolveBackHref("/garden/plants", "/gardens/plants"), "/dashboard");

  trail("/gardens/plants", "/garden/plants");
  assert.equal(resolveBackHref("/garden/plants", "/gardens/plants"), "/gardens/plants");
});

test("moving around inside one surface never becomes its own back target", () => {
  trail("/dashboard", "/garden/plants", "/garden/plants?note=roses", "/garden/plants?note=tulips");
  assert.equal(resolveBackHref("/garden/plants?note=tulips", "/gardens/plants"), "/dashboard");
});

test("the resolver prefers the visited page over the fixed fallback", () => {
  trail("/dashboard", "/garden/plants", "/gardens/plants");
  assert.equal(resolveBackHref("/gardens/plants", "/dashboard"), "/garden/plants");
});

test("following back unwinds the trail instead of bouncing between two pages", () => {
  // Garden chat and the Quartz garden each link to the other, so without
  // unwinding they are each other's back target forever.
  trail("/dashboard", "/garden/plants", "/gardens/plants");

  const first = resolveBackHref("/gardens/plants", "/dashboard");
  assert.equal(first, "/garden/plants");
  consumeBackTo(first);
  recordVisit(first);

  const second = resolveBackHref("/garden/plants", "/gardens/plants");
  assert.equal(second, "/dashboard");
  consumeBackTo(second);
  recordVisit(second);

  assert.equal(resolveBackHref("/dashboard", "/dashboard"), "/dashboard");
});

test("a trail that already bounced escapes in one click, not one click per bounce", () => {
  trail(
    "/dashboard",
    "/gardens/plants",
    "/garden/plants",
    "/gardens/plants",
    "/garden/plants",
    "/gardens/plants",
  );

  const first = resolveBackHref("/gardens/plants", "/dashboard");
  assert.equal(first, "/garden/plants");
  consumeBackTo(first);
  recordVisit(first);

  assert.equal(resolveBackHref("/garden/plants", "/gardens/plants"), "/dashboard");
});

test("following back to an unvisited fallback drops the page being left", () => {
  trail("/gardens/plants");
  consumeBackTo("/dashboard");
  recordVisit("/dashboard");
  assert.equal(resolveBackHref("/dashboard", "/dashboard"), "/dashboard");
});

test("the back control unwinds the trail without changing before navigation", () => {
  const backLink = fs.readFileSync(
    new URL("../src/app/components/back-link.tsx", import.meta.url),
    "utf8",
  );
  assert.match(backLink, /href=\{renderedHref\}/);
  assert.match(backLink, /onNavigate=\{\(\) => \{/);
  assert.match(
    backLink,
    /setPendingBack\(\{ pathname, href: renderedHref \}\);[\s\S]*consumeBackTo\(renderedHref\)/,
  );
  assert.match(
    backLink,
    /pendingBack\?\.pathname === pathname \? pendingBack\.href : href/,
  );
  assert.doesNotMatch(backLink, /onClick=.*consumeBackTo/);
});

test("a deep link with no trail falls back to the fixed parent", () => {
  trail();
  assert.equal(resolveBackHref("/garden/plants", "/gardens/plants"), "/gardens/plants");

  trail("/garden/plants");
  assert.equal(resolveBackHref("/garden/plants", "/gardens/plants"), "/gardens/plants");
});

test("auth and api routes are never offered as a back target", () => {
  trail("/dashboard", "/auth/login", "/garden/plants");
  assert.equal(resolveBackHref("/garden/plants", "/gardens/plants"), "/dashboard");
});

test("cross-origin and unparseable locations are ignored", () => {
  trail("/dashboard");
  recordVisit("https://example.com/elsewhere");
  recordVisit("::not a url::");
  assert.equal(resolveBackHref("/garden/plants", "/gardens/plants"), "/dashboard");
});

test("the trail stays bounded", () => {
  installWindow();
  for (let index = 0; index < 60; index += 1) recordVisit(`/notes/${index}`);
  const raw = JSON.parse(globalThis.window.sessionStorage.getItem("breadboard:nav-trail"));
  assert.ok(raw.length <= 20, `expected a bounded trail, got ${raw.length}`);
  assert.equal(raw[raw.length - 1], "/notes/59");
});

test("subscribers are notified so back targets refresh on navigation", () => {
  installWindow();
  let notifications = 0;
  const unsubscribe = subscribeToTrail(() => {
    notifications += 1;
  });
  recordVisit("/dashboard");
  recordVisit("/dashboard");
  recordVisit("/garden/plants");
  unsubscribe();
  recordVisit("/gardens/plants");
  assert.equal(notifications, 2);
});

test("labels describe where the resolved target lands", () => {
  installWindow();
  assert.equal(backLabelFor("/dashboard", "Back"), "Back to dashboard");
  assert.equal(backLabelFor("/gardens/plants", "Back"), "Back to workspace");
  assert.equal(backLabelFor("/garden/plants?note=roses", "Back"), "Back to garden");
  assert.equal(backLabelFor("/garden?view=public", "Back"), "Back to library");
  assert.equal(backLabelFor("/gardens/plants/pdf/paper", "Back"), "Back to PDF");
  assert.equal(backLabelFor("/somewhere-else", "Back to dashboard"), "Back");
});

test("the Quartz garden routes its back control through the trail", () => {
  const quartzPage = fs.readFileSync(
    new URL("../src/app/garden/[clusterSlug]/page.tsx", import.meta.url),
    "utf8",
  );
  const layout = fs.readFileSync(new URL("../src/app/layout.tsx", import.meta.url), "utf8");

  assert.match(quartzPage, /<BackLink/);
  assert.match(quartzPage, /'Back to workspace'/);
  assert.doesNotMatch(quartzPage, /Back to garden chat/);
  assert.doesNotMatch(quartzPage, /href=\{cluster\.isOwner \? `\/gardens\//);
  assert.match(layout, /<NavigationTrail \/>/);
});

test("garden chat returns to Terminal with a single native navigation", () => {
  // Two surfaces that link to each other cannot both defer to the trail without
  // becoming each other's back target, so garden chat is the fixed end. This
  // exit also bypasses a client transition: the workspace has enough live
  // observers that waiting for its React tree to tear down made the first click
  // intermittently appear to do nothing.
  const gardenChat = fs.readFileSync(
    new URL("../src/app/gardens/[clusterSlug]/workspace-client.tsx", import.meta.url),
    "utf8",
  );

  const homeLink = gardenChat.match(/<Link\s+href="\/new-tab"[\s\S]*?<\/Link>/)?.[0];
  assert.ok(homeLink, "expected a fixed link to Terminal");
  assert.match(homeLink, /aria-label="Back to home"/);
  assert.match(homeLink, /onNavigate=\{\(event\) => \{\s*event\.preventDefault\(\);\s*window\.location\.assign\("\/new-tab"\);\s*\}\}/);
});

test("Profile returns to its source page, including the Terminal launcher", () => {
  const profile = fs.readFileSync(
    new URL("../src/app/profile/profile-client.tsx", import.meta.url),
    "utf8",
  );

  assert.doesNotMatch(profile, /<BackLink[^>]*\sfixed\b/);
  for (const source of ['/new-tab', '/plan?view=calendar', '/gardens/plants?note=roses']) {
    trail(source, '/profile', '/profile?tab=knowledge');
    assert.equal(resolveBackHref('/profile?tab=knowledge', '/dashboard'), source);
  }
});

test("a fresh Settings tab retains its source through reloads and Knowledge tab changes", () => {
  trail();
  const source = '/gardens/plants?note=roses#heading';
  const href = withProfileReturnTo('/settings', source);
  recordVisit(href);
  assert.equal(resolveBackHref(href, '/dashboard'), source);
  assert.equal(resolveBackHref(`${href}&tab=knowledge`, '/dashboard'), source);
  assert.equal(backLabelFor(source, 'Back'), 'Back to workspace');
  assert.equal(backLabelFor('/new-tab', 'Back'), 'Back to Terminal');
  assert.equal(backLabelFor('/settings', 'Back'), 'Back to settings');
  assert.equal(backLabelFor('/profile', 'Back'), 'Back to settings');
  // A browser may copy the opener's session storage into the new tab.
  recordVisit('/calendar');
  recordVisit(href);
  assert.equal(resolveBackHref(href, '/dashboard'), source);
});

test("Settings treats the legacy Profile route as the same page", () => {
  trail('/new-tab', '/profile', '/settings');
  assert.equal(resolveBackHref('/settings', '/dashboard'), '/new-tab');
  assert.equal(withProfileReturnTo('/settings', '/profile?tab=knowledge'), '/settings');
});

test("switching between Settings and Screen Time preserves the back destination", () => {
  trail('/new-tab', '/settings', '/screen-time', '/settings', '/screen-time');
  assert.equal(resolveBackHref('/screen-time', '/dashboard'), '/new-tab');
  assert.equal(resolveBackHref('/settings', '/dashboard'), '/new-tab');

  trail();
  const source = '/gardens/plants?note=roses#heading';
  const href = withProfileReturnTo('/settings', source);
  assert.equal(resolveBackHref(href.replace('/settings', '/screen-time'), '/dashboard'), source);
});

test("Profile return links reject external, auth, malformed and self destinations", () => {
  trail();
  for (const source of ['https://example.com/', '//example.com/', '/auth/login', '/api/profile', 'javascript:alert(1)', '/profile?tab=knowledge']) {
    assert.equal(withProfileReturnTo('/profile', source), '/profile');
    assert.equal(resolveBackHref(`/profile?returnTo=${encodeURIComponent(source)}`, '/dashboard'), '/dashboard');
  }
  assert.equal(withProfileReturnTo('/plan', '/new-tab'), '/plan');
  assert.equal(withProfileReturnTo('https://example.com/profile', '/new-tab'), 'https://example.com/profile');
});

test("page navigation retains the current screen and uses only the global progress bar", () => {
  const layout = fs.readFileSync(
    new URL("../src/app/layout.tsx", import.meta.url),
    "utf8",
  );

  assert.match(layout, /<NavigationProgress \/>/);
  // A route-level Suspense fallback replaces the outgoing page before the
  // destination arrives, which also completes the progress bar too early.
  for (const route of ["new-tab", "dashboard", "garden", "gardens", "profile", "browser",
    "plan", "calendar", "buzz", "hooks", "map", "pomodoro", "processes", "workflows", "worldmonitor"]) {
    assert.equal(
      fs.existsSync(new URL(`../src/app/${route}/loading.tsx`, import.meta.url)),
      false,
      `${route} must wait for its page instead of replacing the current screen with a loader`,
    );
  }
});

test("reloading the embedded garden does not stack a history entry", () => {
  const gardenClient = fs.readFileSync(
    new URL("../src/app/garden/[clusterSlug]/garden-client.tsx", import.meta.url),
    "utf8",
  );
  const spa = fs.readFileSync(
    new URL("../../quartz/quartz/components/scripts/spa.inline.ts", import.meta.url),
    "utf8",
  );

  assert.doesNotMatch(gardenClient, /iframeRef\.current\.src = /);
  assert.match(gardenClient, /frameWindow\.location\.replace\(url\)/);
  assert.match(spa, /function hardNavigate/);
  assert.doesNotMatch(spa, /\.catch\(\(\) => \{\s*window\.location\.assign/);
});

test("embedded gardens retry a temporary unpublished Quartz response", () => {
  const gardenClient = fs.readFileSync(
    new URL("../src/app/garden/[clusterSlug]/garden-client.tsx", import.meta.url),
    "utf8",
  );
  const breadboardBridge = fs.readFileSync(
    new URL("../../quartz/quartz/components/scripts/breadboardAI.inline.ts", import.meta.url),
    "utf8",
  );

  assert.match(gardenClient, /quartzDocumentReadyRef/);
  assert.match(gardenClient, /quartzLastMessageAtRef\.current = Date\.now\(\)/);
  const retry = gardenClient.match(/quartzRetryTimerRef\.current = window\.setTimeout\([\s\S]*?\}, 2_500\);/)?.[0];
  assert.ok(retry, "expected a delayed automatic retry after loading the frame");
  assert.match(retry, /quartzDocumentReadyRef\.current \|\| iframe\.src !== loadedSource/);
  assert.match(retry, /replaceQuartzLocation\(\s*iframe,\s*note\s*\? quartzUrlWithRefresh\(quartzBaseUrl, clusterSlug, \.\.\.note\.split\('\/'\)\.filter\(Boolean\)\)\s*: quartzUrlWithRefresh\(quartzBaseUrl, clusterSlug\)/);
  assert.match(breadboardBridge, /type: "second-brain:quartz-ready"/);
  assert.match(
    breadboardBridge,
    /window\.addEventListener\("load", postReady, \{ once: true \}\)/,
  );
});
