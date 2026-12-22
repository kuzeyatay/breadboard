import { SEARCH_PLACES } from "./breadboard-search.ts";
import { describeTabUrl } from "./desktop-browser-tabs.ts";
import { isLocalPathInput } from "./local-path-input.ts";
import { OFFICE_KINDS } from "./office/types.ts";

export interface PathItem { label: string; href: string }

export const TERMINAL: PathItem = { label: "Terminal", href: "/terminal" };
export const GARDENS: PathItem = { label: "Gardens", href: "/garden" };
export const SPACES: PathItem = { label: "Spaces", href: "/spaces" };
export const spaceCategories = [
  ...OFFICE_KINDS.map(kind => ({ label: kind.label, href: "/spaces?tab=" + kind.tab })),
  { label: "Workflows", href: "/spaces?tab=workflows" },
];

function routeName(path: string) {
  return describeTabUrl(new URL(path, "https://breadboard.local").href).label;
}

/** Some tab names differ from their routes (Organization, for instance). */
const places: PathItem[] = [
  ...SEARCH_PLACES.map(({ title: label, href }) => ({ label, href })),
  GARDENS, SPACES,
  ...["/code", "/knowledge", "/crumbs", "/screen-time", "/gestures", "/browser",
    "/hooks", "/processes", "/scheduled", "/map", "/ai-tabs", "/worldmonitor"].map(href => ({ label: routeName(href), href })),
];

// Calendar and Screen Time are reached through Plan and Settings respectively.
export const terminalDestinations = [
  GARDENS, SPACES, ...places.filter(item =>
    ![TERMINAL.href, GARDENS.href, SPACES.href, "/plan?view=calendar", "/screen-time"].includes(item.href)),
];

export function tabPath(pathname: string, search = ""): PathItem[] {
  if (pathname === SPACES.href) {
    const tab = new URLSearchParams(search).get("tab");
    const category = spaceCategories.find(item => item.href === "/spaces?tab=" + tab);
    return category ? [SPACES, category] : [SPACES];
  }
  const label = routeName(pathname);
  return label === TERMINAL.label ? [] : [{ label, href: pathname === "/profile" ? "/settings" : pathname }];
}

export type AddressTarget = { kind: "app" | "web"; href: string } | { kind: "garden"; name: string }
  | { kind: "local"; input: string };

/** Accept a local file or folder, app path, breadcrumb trail, or HTTP(S) address. */
export function resolveNavbarAddress(input: string, items: PathItem[], current: string): AddressTarget | null {
  const value = input.trim();
  if (!value) return null;
  if (isLocalPathInput(value)) return { kind: "local", input: value };
  const here = new URL(current);
  if (value.startsWith("/") || /^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value, here);
      if (url.username || url.password) return null;
      if (url.origin !== here.origin) return { kind: "web", href: url.href };
      return { kind: "app", href: url.href };
    } catch { return null; }
  }
  const trail = value.split(/[\\/›>]/).map(part => part.trim().toLowerCase()).filter(Boolean);
  const names = items.map(item => item.label.toLowerCase());
  const end = names.findLastIndex((_, i) => i >= trail.length - 1 && names.slice(i + 1 - trail.length, i + 1).join("/") === trail.join("/"));
  if (trail.length && end >= 0) {
    return { kind: "app", href: items[end].href };
  }
  if (trail[0] === "terminal") trail.shift();
  const place = trail.length === 1 && places.find(item => item.label.toLowerCase() === trail[0]);
  if (place) return { kind: "app", href: place.href };
  if (trail.length === 2 && trail[0] === "gardens") {
    return { kind: "garden", name: trail[1] };
  }
  if (trail.join("/") === "plan/calendar") return { kind: "app", href: "/plan?view=calendar" };
  if (trail.join("/") === "settings/screen time") return { kind: "app", href: "/screen-time" };
  if (trail.length === 2 && trail[0] === "spaces") {
    const category = trail[1] === "workflows" ? "workflows" : OFFICE_KINDS.find(
      item => item.label.toLowerCase() === trail[1] || item.tab === trail[1],
    )?.tab;
    if (category) return { kind: "app", href: "/spaces?tab=" + category };
  }
  // Only infer a scheme for host-like input. Other schemes and mistyped
  // place names stay in the field for correction.
  try {
    if (/\s|\\/.test(value)) return null;
    const url = new URL("https://" + value);
    if (url.username || url.password || !/^(?:localhost|\[[\da-f:]+\]|[^:]+\.[^:]+)$/i.test(url.hostname)) return null;
    return { kind: "web", href: url.href };
  } catch { return null; }
}
