// A selection belongs to one visible pane and one signed-in owner. Store
// identity only. The caller must separately validate content revisions before
// reusing any documents, chat rows or other previously fetched private data.
export type OwnedWorkspace = {
  viewerUserId: number;
  gardenId: number;
  clusterSlug: string;
  clusterName: string;
  isOwner: true;
  clusterVisibility: "private";
  chatAccessible: boolean;
  forkAllowed: boolean;
};

type Lookup = (slug: string, signal: AbortSignal) => Promise<unknown>;

function checkedWorkspace(value: unknown, owner: number, slug: string, expected?: number): OwnedWorkspace {
  const row = value as Record<string, unknown> | null;
  if (!row || row.user_id !== owner || row.isOwner !== true || row.visibility !== "private" ||
      row.slug !== slug || typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id <= 0 ||
      (expected !== undefined && expected !== row.id) || typeof row.name !== "string" || !row.name.trim() ||
      typeof row.chat_accessible !== "boolean" || typeof row.fork_allowed !== "boolean") {
    throw Error("Garden access or identity changed");
  }
  return {
    viewerUserId: owner, gardenId: row.id, clusterSlug: slug, clusterName: row.name,
    isOwner: true, clusterVisibility: "private", chatAccessible: row.chat_accessible, forkAllowed: row.fork_allowed,
  };
}

export class GardenWorkspaceSelection {
  private readonly owner: number;
  private pending?: AbortController;
  private closed = false;

  constructor(owner: number) {
    if (!Number.isSafeInteger(owner) || owner <= 0) throw Error("Missing Garden owner");
    this.owner = owner;
  }

  cancel() {
    this.pending?.abort();
    this.pending = undefined;
  }

  dispose() {
    this.closed = true;
    this.cancel();
  }

  // Commit and invalidate run synchronously, inside the identity check. Late
  // responses cannot publish a previously selected workspace, even if a
  // transport ignores cancellation or the same slug is reselected.
  async select(slug: string, expected: number | undefined, lookup: Lookup,
    commit: (workspace: OwnedWorkspace) => void, invalidate: () => void): Promise<boolean> {
    this.cancel();
    if (this.closed) return false;
    const current = new AbortController();
    this.pending = current;
    try {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw Error("Invalid Garden slug");
      const signal = AbortSignal.any([current.signal, AbortSignal.timeout(10000)]);
      const result = await lookup(slug, signal);
      if (current !== this.pending) return false;
      signal.throwIfAborted();
      commit(checkedWorkspace(result, this.owner, slug, expected));
      return true;
    } catch (error) {
      if (current !== this.pending) return false;
      invalidate();
      throw error;
    } finally {
      if (current === this.pending) this.pending = undefined;
    }
  }
}
