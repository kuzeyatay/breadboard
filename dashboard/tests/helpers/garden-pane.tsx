// The same production viewer and controls are mounted in each experiment.
// Only the number of WebContents and the model selection path change.
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import GardenFileViewer from "../../src/app/garden/garden-file-viewer";
import { GardenReadingPane, type ReadingModel } from "../../src/lib/garden-files/reading-pane";

const container = document.getElementById("root")!;
const reader = new GardenReadingPane(1, "demo");
const ids: string[] = JSON.parse(document.getElementById("ids")!.textContent!);

// The reader verifies real owner access. Give the fixture a read-only projection
// in every arm without changing the reader's file or replacing its scroll state.
function readingView(holder: { model: ReadingModel }) {
  const source = holder.model.file;
  const file = { ...source, canEdit: false, capabilities: { ...source.capabilities, editor: null } };
  const reading = {
    file, text: holder.model.text,
    get top() { return holder.model.top; },
    set top(value: number) { holder.model.top = value; },
    get left() { return holder.model.left; },
    set left(value: number) { holder.model.left = value; },
  };
  return <GardenFileViewer key={file.id} file={file} reading={reading} onClose={() => {}} onChanged={() => {}} />;
}

function mountView(model: ReadingModel) {
  const host = document.createElement("div");
  host.style.cssText = "position:absolute;inset:0;visibility:hidden;pointer-events:none";
  host.inert = true;
  container.append(host);
  const mount = createRoot(host);
  const holder = { model };
  const dispose = () => { mount.unmount(); host.remove(); };
  try {
    flushSync(() => mount.render(readingView(holder)));
    const box = host.querySelector("pre");
    if (!box || host.querySelector("textarea,input,[contenteditable=true],iframe")) throw Error("Expected read-only text");
    return {
      holder, box, host, dispose,
      hide(keepPainted = false) {
        const focus = document.activeElement;
        if (focus instanceof HTMLElement && host.contains(focus)) focus.blur();
        const selection = window.getSelection();
        if (selection && (host.contains(selection.anchorNode) || host.contains(selection.focusNode))) selection.removeAllRanges();
        host.inert = true;
        host.style.pointerEvents = "none";
        host.style.visibility = keepPainted ? "visible" : "hidden";
        host.setAttribute("aria-hidden", "true");
      },
      show() {
        host.removeAttribute("aria-hidden");
        host.style.visibility = "visible";
        host.style.pointerEvents = "auto";
        host.inert = false;
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

// A pane owns the only open() path into its reader. Mirror successful accesses
// in LRU order, using the reader's actual retained count after byte eviction.
function retainedViews(reader: GardenReadingPane, mount: typeof mountView, layered = false) {
  const views = new Map<string, ReturnType<typeof mount>>();
  let active: ReturnType<typeof mount> | undefined;
  let outgoing: ReturnType<typeof mount> | undefined;
  let generation = 0;
  let layerHints = 0;
  function updateLayers() {
    // Chromium decides whether to keep rasterized pixels. Hint only the two
    // most recently authorized surfaces, with no transition or crossfade.
    const ordered = [...views.values()];
    const warm = ordered.at(-2);
    layerHints = 0;
    for (const view of ordered) {
      const { host } = view;
      if (view !== active && (!host.inert || host.style.pointerEvents !== "none" ||
          host.getAttribute("aria-hidden") !== "true")) throw Error("Interactive inactive view");
      if (view === active || view === warm) {
        host.style.willChange = "opacity";
        host.style.opacity = view === active ? "1" : "0";
        host.style.visibility = "visible";
      } else if (host.style.willChange) {
        host.style.visibility = "hidden";
        host.style.willChange = "";
        host.style.opacity = "";
      }
      if (host.style.willChange === "opacity") layerHints++;
    }
  }
  function clear() {
    generation++;
    reader.clear();
    layerHints = 0;
    active = undefined;
    outgoing = undefined;
    for (const view of views.values()) view.dispose();
    views.clear();
  }
  return {
    get active() { return active; },
    get size() { return views.size; },
    get layerHints() { return layered ? layerHints : undefined; },
    clear,
    async open(id: string) {
      const request = ++generation;
      try {
        // Keep only the already displayed document painted until its successor
        // is authorized. It can no longer receive input. Never present an old
        // copy of the requested document, even on a rapid A-B-A sequence.
        outgoing = active ?? outgoing;
        if (outgoing?.holder.model.file.id === id) {
          outgoing.hide();
          outgoing = undefined;
        } else outgoing?.hide(true);
        active = undefined;
        const opened = await reader.open(id);
        if (request !== generation) return null;
        if (!opened?.model || opened.model.file !== opened.file || !reader.size) throw Error("Missing verified text");
        const model = opened.model;
        const file = model.file;
        const existing = views.get(id);
        const previous = existing?.holder.model;
        if (previous && (file.revision < previous.file.revision || file.version < previous.file.version)) {
          throw Error("Older file response");
        }
        const same = previous && previous.file.revision === file.revision && previous.file.version === file.version;
        if (same && (previous.text !== model.text || previous.file.path !== file.path || previous.file.name !== file.name)) {
          throw Error("Conflicting file revision");
        }
        // The layered variant swaps opacity below. Its outgoing view is
        // already inert, and toggling visibility would invalidate its paint.
        if (!layered) outgoing?.hide();
        outgoing = undefined;
        if (existing && !same) existing.dispose();
        if (!same) views.delete(id);
        const view = same && existing ? existing : mount(model);
        view.holder.model = model;
        views.delete(id);
        views.set(id, view);
        while (views.size > reader.size) {
          const [old, stale] = views.entries().next().value!;
          views.delete(old);
          stale.dispose();
        }
        const bytes = [...views.values()].reduce((sum, item) => sum + item.holder.model.text.length * 2, 0);
        if (views.size !== reader.size || bytes !== reader.textBytes) throw Error("Reader and views diverged");
        active = view;
        if (layered) updateLayers();
        view.show();
        return view;
      } catch (error) {
        if (request === generation) clear();
        throw error;
      }
    },
  };
}

const retained = location.hash === "#retained" || location.hash === "#layered"
  ? retainedViews(reader, mountView, location.hash === "#layered") : null;
const root = retained ? null : createRoot(container);
const original = new WeakMap<HTMLPreElement, number>();
let current = -1;
let trusted = false;
function content(index: number) {
  const box = retained ? retained.active?.box : container.querySelector("pre");
  if (!box || !box.textContent?.startsWith("Document " + index + "\n") ||
      box.closest("section")?.getAttribute("aria-label") !== "Notes " + index + ".txt" ||
      box.closest("[inert]") || !box.isConnected) {
    throw Error("Wrong reading model");
  }
  return box;
}

Object.assign(window, {
  async selectFile(index: number, first: boolean) {
    if (current !== index) {
      current = -1;
      if (retained) {
        const view = await retained.open(ids[index]!);
        if (!view || view !== retained.active) throw Error("Superseded file switch");
      } else {
        const opened = await reader.open(ids[index]!);
        if (!opened?.model) throw Error("Missing file preview");
        const element = readingView({ model: opened.model });
        flushSync(() => root!.render(element));
      }
      current = index;
    }
    const box = content(index);
    const reused = original.get(box) === index;
    if (first) original.set(box, index);
    const top = 120 + 20 * index;
    if (first) box.scrollTop = top;
    if (Math.abs(box.scrollTop - top) > 1 || box.scrollHeight <= box.clientHeight) throw Error("Lost file position");
    trusted = false;
    container.addEventListener("click", event => {
      trusted = event.isTrusted && event.target === box && current === index && !box.closest("[inert]");
    }, { once: true, capture: true });
    const bounds = box.getBoundingClientRect();
    const topEdge = Math.ceil(bounds.top), left = Math.ceil(bounds.left);
    if (document.elementFromPoint(left + 80, topEdge + 35) !== box || document.activeElement?.closest("[inert]")) {
      throw Error("Inactive file received focus or pointer input");
    }
    return { top: topEdge, left, size: reader.size, retained: retained?.size, textBytes: reader.textBytes, reused,
      layerHints: retained?.layerHints };
  },
  async clicked(index: number) {
    for (let i = 0; i < 80 && !trusted; i++) await new Promise(resolve => setTimeout(resolve, 5));
    return trusted && current === index && Math.abs(content(index).scrollTop - (120 + 20 * index)) <= 1;
  },
  stillVisible(index: number) {
    return current === index && Math.abs(content(index).scrollTop - (120 + 20 * index)) <= 1;
  },
});
