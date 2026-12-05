import { gardenDocumentHref, type GardenDocumentRouteInput } from "./garden-document-route.ts";
import { GARDENS, SPACES, TERMINAL, spaceCategories, terminalDestinations, type PathItem } from "./navbar-path.ts";
import { OFFICE_KINDS, spacesEditHref, type OfficeFile } from "./office/types.ts";

type Directory = {
  items?: PathItem[];
  load?: (signal: AbortSignal) => Promise<PathItem[]>;
  empty?: string;
};

async function list<T>(url: string, key: string, signal: AbortSignal): Promise<T[]> {
  const response = await fetch(url, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Unable to load locations");
  const data = await response.json();
  if (!Array.isArray(data[key])) throw new Error("Missing location list");
  return data[key];
}

/** Resolve the children of one breadcrumb. Only the open menu loads a listing. */
export function navbarDirectory(href: string | undefined, workspace: boolean): Directory | null {
  if (!href) return { items: [TERMINAL, GARDENS, SPACES, { label: "Settings", href: "/settings" }] };
  if (href === TERMINAL.href) return { items: terminalDestinations };
  if (href === "/plan") return { items: [
    { label: "Board", href: "/plan?view=board" }, { label: "Calendar", href: "/plan?view=calendar" },
  ] };
  if (href === "/settings") return { items: [{ label: "Screen Time", href: "/screen-time" }] };
  if (href === GARDENS.href) return {
    empty: "No gardens yet",
    load: async signal => {
      const gardens = await list<{ name: string; slug: string }>("/api/clusters", "clusters", signal);
      return gardens.map(garden => ({
        label: garden.name, href: (workspace ? "/gardens/" : "/garden/") + encodeURIComponent(garden.slug),
      }));
    },
  };
  const garden = /^\/gardens?\/([^/?#]+)$/.exec(href);
  if (garden) return {
    empty: "No notes in this garden",
    load: async signal => {
      const notes = await list<GardenDocumentRouteInput & { title: string }>(
        "/api/documents?clusterSlug=" + garden[1], "documents", signal);
      return notes.map(note => ({ label: note.title || note.slug, href: gardenDocumentHref(garden[1], note) }));
    },
  };
  if (href === SPACES.href) return { items: spaceCategories };
  if (href.startsWith("/spaces?")) {
    const tab = new URLSearchParams(href.slice(href.indexOf("?") + 1)).get("tab");
    if (tab === "workflows") return {
      empty: "No saved workflows",
      load: async signal => {
        const workflows = await list<{ id: string; name: string }>("/api/workflows/local", "workflows", signal);
        return workflows.map(item => ({ label: item.name, href: "/workflows?workflow=" + encodeURIComponent(item.id) }));
      },
    };
    if (OFFICE_KINDS.some(kind => kind.tab === tab)) return {
      empty: "No files in this category",
      load: async signal => {
        const files = await list<OfficeFile>("/api/office/files", "files", signal);
        return files.filter(file => file.tab === tab).map(file => ({ label: file.name, href: spacesEditHref(file) }));
      },
    };
  }
  return null;
}
