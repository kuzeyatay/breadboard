/**
 * Spaces keeps files that belong to no workspace in one Garden of this name.
 * It is storage, not a workspace: Garden lists (home cards, new-tab launcher)
 * leave it out. Spaces and the workflow run drawer still find it by name.
 */
export const SPACES_ROOT_NAME = "Root";
export const SPACES_ROOT_DESCRIPTION = "Spaces files that belong to no workspace.";

export function isSpacesRootGarden(garden: { name: string }): boolean {
  return garden.name === SPACES_ROOT_NAME;
}

export const SPACES_WORKSPACE_KEY = "breadboard:office:workspace";

export function isSpacesWorkspace(value: unknown): value is { slug: string; name: string } {
  return value !== null && typeof value === "object" &&
    "slug" in value && typeof value.slug === "string" && value.slug.length > 0 &&
    "name" in value && typeof value.name === "string";
}

/** The server reuses the owner's existing Root when two first saves overlap. */
export async function createSpacesRoot(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch("/api/clusters", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: SPACES_ROOT_NAME, description: SPACES_ROOT_DESCRIPTION }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || typeof body?.slug !== "string" || !body.slug) {
    throw new Error(body?.error || "The workspace could not be created.");
  }
  return { slug: body.slug, name: SPACES_ROOT_NAME };
}

/** Older versions stored the selected slug directly and used "none" for no workspace. */
export function readSpacesDestination(stored: string | null): string | null {
  if (stored === "none") return "";
  return stored?.startsWith("garden:") ? stored.slice("garden:".length) : stored;
}

export function storeSpacesDestination(slug: string): string {
  return slug === "none" ? "garden:none" : slug || "none";
}

export function resolveSpacesDestination(workspaces: { slug: string; name: string }[], selected: string | null): string {
  if (selected === "") return "";
  const named = workspaces.filter(garden => !isSpacesRootGarden(garden));
  return named.find(garden => garden.slug === selected)?.slug ?? named[0]?.slug ?? "";
}
