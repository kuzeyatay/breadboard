// The figure index: for every Garden, a saved list of the figures in its
// documents, so a chat turn can find a picture without re-reading the Garden.
// It is a feature of every Garden, kept up to date by itself. Server-only.
//
// Why it exists: listing a Garden's figures walks every page and checks every
// image (21 s for a Garden of 2,855 figures on an idle machine, over a minute
// inside the running app). Done at the moment a turn needed it, the first
// figure question in a Garden ran out of time and got no picture; kept only in
// memory, that happened again after every restart.
//
// How it stays current, for any user and any Garden:
//   - the list is saved under the data directory with a signature of the
//     Garden's contents (its folders, its assets, its visual catalog). A
//     document added by anyone, from any process, changes the signature;
//   - a saved list always answers at once. When the signature no longer
//     matches, or the list is a day old, it is rebuilt in the background
//     while the old one keeps answering;
//   - an upload asks for a rebuild directly when it finishes
//     (refreshGardenFigures), so the new figures are there before the next
//     question, not after it;
//   - a Garden with no saved list is read once (a turn starts that read at
//     its beginning), and everyone waiting shares that one read.
// The file is a cache: overwritten in place, never authoritative, safe to
// lose. A figure is still checked to exist when it is listed.
import { externalRuntimeFilesystem as fs } from "../external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import { gardenDirectory } from "../garden-directory.ts";
import { dashboardDataDir } from "../runtime-paths.ts";
import type { GardenFigure } from "./companion-photos.ts";

const VERSION = 3;
/** Edits inside existing pages do not change the signature; a day-old list is rebuilt regardless. */
export const REFRESH_AFTER_MS = 24 * 60 * 60_000;
/** The signature costs a few dozen file stats; a busy chat does not need it more often than this. */
const SIGNATURE_EVERY_MS = 30_000;

interface SavedIndex {
  version: number;
  garden: string;
  builtAt: number;
  signature: string;
  figures: GardenFigure[];
}

export type FigureLister = (contentPath: string, garden: { slug: string; name: string }) => Promise<GardenFigure[]>;

interface Entry {
  current?: SavedIndex;
  /** The one read in flight for this Garden, shared by everyone waiting on it. */
  building?: Promise<SavedIndex>;
  /** The Garden changed while it was being read: read it once more afterwards. */
  again?: boolean;
  loaded?: Promise<void>;
  signature?: { value: string; at: number };
}

const holder = globalThis as typeof globalThis & { __bbGardenFigureIndex?: Map<string, Entry> };
const entries = holder.__bbGardenFigureIndex ??= new Map<string, Entry>();

/**
 * Where the lists are saved: the app's data directory. Without one (a
 * dashboard or a test started straight from the source tree) nothing is
 * saved and the list lives in memory only: a file written beside the source
 * is picked up by the next build as part of the program, which its trace
 * safety check rightly refuses.
 */
export function gardenFigureIndexDirectory(): string | null {
  return process.env.BREADBOARD_DATA_DIR?.trim() ? path.join(dashboardDataDir(), "cache", "garden-figure-index") : null;
}

function indexFile(directory: string, slug: string): string {
  return path.join(directory, `${slug.replace(/[^a-z0-9._-]/gi, "_")}.json`);
}

/**
 * What changes when a Garden gains or loses documents: the entries of its
 * folder, of its sources, and of its assets (a directory's modified time moves
 * when something is added to or removed from it), and its visual catalog.
 */
export async function gardenContentSignature(contentPath: string, slug: string): Promise<string> {
  const root = gardenDirectory(slug, contentPath);
  const parts: string[] = [];
  const stamp = async (relative: string) => {
    try {
      const stat = await fs.promises.stat(path.join(root, relative));
      parts.push(`${relative}:${Math.round(stat.mtimeMs)}:${stat.isDirectory() ? "d" : stat.size}`);
    } catch {
      parts.push(`${relative}:-`);
    }
  };
  let children: string[] = [];
  try { children = (await fs.promises.readdir(root)).filter((name) => !name.startsWith(".")).sort(); } catch { /* a Garden that is gone has an empty list */ }
  await Promise.all([".", ...children, "assets/source-visuals", ".breadboard/source-visuals.json"].map(stamp));
  return parts.sort().join("|");
}

async function readSaved(file: string | null, slug: string): Promise<SavedIndex | undefined> {
  if (!file) return undefined;
  try {
    const saved = JSON.parse(await fs.promises.readFile(file, "utf8")) as SavedIndex;
    return saved?.version === VERSION && saved.garden === slug && Array.isArray(saved.figures)
      && Number.isFinite(saved.builtAt) && typeof saved.signature === "string" ? saved : undefined;
  } catch {
    // No file yet, or one cut short by a crash: the Garden is read again.
    return undefined;
  }
}

async function writeSaved(file: string | null, index: SavedIndex): Promise<void> {
  if (!file) return;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  // Written beside the file and moved over it, so a reader never sees half a list.
  const partial = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(partial, JSON.stringify(index));
  await fs.promises.rename(partial, file);
}

/** Reads a Garden's figures from its pages. Slow: only ever run to build or refresh the saved list. */
const listFromPages: FigureLister = async (contentPath, garden) => {
  const { inventoryGardenSourceFigures } = await import("../hermes/garden-source-figures.ts");
  const list: GardenFigure[] = [];
  for await (const { node, figure } of inventoryGardenSourceFigures(contentPath, garden.slug)) {
    list.push({
      gardenId: garden.slug, gardenName: garden.name, pageTitle: node.title,
      imagePath: figure.imagePath, caption: figure.caption, description: figure.description, visibleText: figure.visibleText,
      sourceCaption: figure.sourceCaption, sourceVisibleText: figure.sourceVisibleText,
      type: figure.type, availability: figure.availability,
      href: `/garden/${garden.slug}?note=${encodeURIComponent(node.relPath.replace(/\.md$/i, ""))}`,
    });
  }
  return list;
};

export interface GardenFiguresInput {
  contentPath: string;
  garden: { slug: string; name: string };
  list?: FigureLister;
  directory?: string;
  now?: () => number;
}

function entryFor(input: GardenFiguresInput): { entry: Entry; file: string | null } {
  const directory = input.directory ?? gardenFigureIndexDirectory();
  const file = directory ? indexFile(directory, input.garden.slug) : null;
  const key = `${input.contentPath}\n${file ?? `memory:${input.garden.slug}`}`;
  let entry = entries.get(key);
  if (!entry) {
    const created: Entry = {};
    created.loaded = readSaved(file, input.garden.slug).then((saved) => { if (saved && !created.current) created.current = saved; });
    entries.set(key, created);
    entry = created;
  }
  return { entry, file };
}

/** `changed`: the caller knows the Garden just changed, so a read already under way has to be repeated. */
function build(input: GardenFiguresInput, entry: Entry, file: string | null, changed = false): Promise<SavedIndex> {
  const now = input.now ?? Date.now;
  if (entry.building) {
    if (changed) entry.again = true;
    return entry.building;
  }
  entry.building = (async () => {
    let index: SavedIndex;
    do {
      entry.again = false;
      // The signature is taken before the read: a document that lands during
      // it leaves the saved signature behind, and the next look rebuilds.
      const signature = await gardenContentSignature(input.contentPath, input.garden.slug);
      const figures = await (input.list ?? listFromPages)(input.contentPath, input.garden);
      index = { version: VERSION, garden: input.garden.slug, builtAt: now(), signature, figures };
      entry.current = index;
      entry.signature = { value: signature, at: now() };
      // The list is good even when it could not be saved; the next start reads the Garden again.
      await writeSaved(file, index).catch(() => undefined);
    } while (entry.again);
    return index;
  })().finally(() => { entry.building = undefined; });
  return entry.building;
}

/**
 * Every figure of one Garden. Answers from the saved list when there is one,
 * rebuilding it in the background when the Garden's contents have changed or
 * the list is old, and reads the Garden only when there is no list at all.
 */
export async function gardenFigures(input: GardenFiguresInput): Promise<GardenFigure[]> {
  const now = input.now ?? Date.now;
  const { entry, file } = entryFor(input);
  await entry.loaded;
  if (!entry.current) return (await build(input, entry, file)).figures;
  if (!entry.signature || now() - entry.signature.at > SIGNATURE_EVERY_MS) {
    entry.signature = { value: await gardenContentSignature(input.contentPath, input.garden.slug), at: now() };
  }
  if (entry.signature.value !== entry.current.signature) {
    // Another process (an upload's worker) may already have saved the new list.
    const saved = await readSaved(file, input.garden.slug);
    if (saved && saved.signature === entry.signature.value) entry.current = saved;
    else void build(input, entry, file).catch(() => undefined);
  } else if (now() - entry.current.builtAt > REFRESH_AFTER_MS) {
    void build(input, entry, file).catch(() => undefined);
  }
  return entry.current.figures;
}

/**
 * Rebuild a Garden's figure list now. Called when a document has just been
 * added to it, so its figures are found by the next question. Never throws:
 * an index that could not be refreshed is rebuilt on the next look.
 */
export async function refreshGardenFigures(input: GardenFiguresInput): Promise<void> {
  try {
    const { entry, file } = entryFor(input);
    await entry.loaded;
    await build(input, entry, file, true);
  } catch {
    // The signature check rebuilds it on the next look.
  }
}

/** For tests: forget what is held in memory (the saved files stay). */
export function forgetGardenFigureIndexes(): void {
  entries.clear();
}
