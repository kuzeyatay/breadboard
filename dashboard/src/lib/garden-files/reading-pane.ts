import { fileRequest } from "./client.ts";
import { gardenFileApi, type GardenFileEntry } from "./types.ts";

export type ReadingModel = {
  file: GardenFileEntry;
  text: string;
  top: number;
  left: number;
};

type OpenResult = {
  file: GardenFileEntry;
  reading?: { owner: number; text?: string; unchanged?: boolean };
};

// Each visible reader has an independent history of *data*, never DOM nodes,
// editors, handles or another pane's active selection.
export class GardenReadingPane {
  private entries = new Map<string, ReadingModel>();
  private pending?: { id: string; abort: AbortController };
  private bytes = 0;
  private owner: number;
  private garden: string;

  constructor(owner: number, garden: string) {
    if (!Number.isSafeInteger(owner) || owner <= 0 || !garden) throw Error("Missing reader owner or Garden.");
    this.owner = owner;
    this.garden = garden;
  }

  cancel() {
    this.pending?.abort.abort();
    this.pending = undefined;
  }

  invalidate(id: string) {
    if (this.pending?.id === id) this.cancel();
    const entry = this.entries.get(id);
    if (entry) {
      this.bytes -= entry.text.length * 2;
      this.entries.delete(id);
    }
  }

  clear() {
    this.cancel();
    this.entries.clear();
    this.bytes = 0;
  }

  get size() { return this.entries.size; }
  get textBytes() { return this.bytes; }

  async open(id: string): Promise<{ file: GardenFileEntry; model?: ReadingModel } | null> {
    this.cancel();
    const current = { id, abort: new AbortController() };
    this.pending = current;
    // Never serve an unverified model, including on an offline return.
    const previous = this.entries.get(id);
    const headers: Record<string, string> = { "x-breadboard-read-owner": String(this.owner) };
    if (previous) headers["x-breadboard-read-version"] = previous.file.revision + "/" + previous.file.version;
    try {
      const signal = AbortSignal.any([current.abort.signal, AbortSignal.timeout(15_000)]);
      const { file, reading } = await fileRequest<OpenResult>(gardenFileApi(this.garden, id), { headers, signal });
      signal.throwIfAborted();
      if (current !== this.pending) return null;
      this.pending = undefined;
      this.invalidate(id);
      if (!file || file.id !== id || file.gardenId !== this.garden || file.deletedAt) {
        throw Error("The requested file changed. Open it again.");
      }
      // Older servers and all unsupported formats use the regular viewer.
      if (!reading) return { file };
      if (reading.owner !== this.owner || !file.canEdit || file.visibility !== "private" ||
          file.kind !== "file" || file.capabilities.viewer !== "text") throw Error("File access changed.");
      let model: ReadingModel;
      if (reading.unchanged) {
        if (!previous || previous.file.revision !== file.revision || previous.file.version !== file.version)
          throw Error("File revision changed. Open the file again.");
        model = { ...previous, file };
      } else {
        if (typeof reading.text !== "string") throw Error("Missing text preview.");
        model = { file, text: reading.text, top: 0, left: 0 };
      }
      this.entries.set(id, model);
      this.bytes += model.text.length * 2;
      while (this.entries.size > 8 || this.bytes > 1024 * 1024) {
        this.invalidate(this.entries.keys().next().value!);
      }
      return { file, model };
    } catch (error) {
      if (current.abort.signal.aborted) return null;
      this.clear();
      throw error;
    } finally {
      if (this.pending === current) this.pending = undefined;
    }
  }
}
