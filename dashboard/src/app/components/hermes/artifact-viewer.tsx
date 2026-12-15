"use client";

// Shared artifact viewer + the small set of constants/helpers every artifact
// surface needs. Everything lives here (not in artifact-panel) so both the
// Artifacts tab and the inline chat cards can import it without a circular
// dependency — artifact-panel imports from this module, never the reverse.

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import { useArtifactDockHost } from "./artifact-dock-host";
import ChatMarkdown from "@/app/components/chat-markdown";
import { markdownReadingMinutes } from "@/lib/markdown-reading-time";
import { isSpiceNetlistArtifact } from "@/lib/netlist-viewer/format";
// This small, browser-safe viewer travels with the panel so opening a CIR file
// cannot be held behind a second JavaScript request with an empty fallback.
import ArtifactNetlistViewer from "./artifact-netlist-viewer";
import ArtifactPreviewLoading from "./artifact-preview-loading";
import { useLoadingTextReveal } from "../loading-text-reveal";
import ArtifactPreviewSurface from "./artifact-preview-surface";
import BreadboardVideoPlayer from "@/app/components/breadboard-video-player";
import {
  ReclaimingAudio,
} from "@/app/components/reclaiming-media";
import { readArtifactTextPreview, type ArtifactTextPreview } from "@/lib/hermes/artifact-text-preview";
import type { HardwareDesign } from "@/lib/hardware/types";
import type { ParametricCADArtifact } from "@/lib/cad/types";
import type { VimaxProduction } from "@/lib/vimax/types";
import type { VoxProduction } from "@/lib/vox-director/types";
import type { SocialsPostDocument } from "@/lib/socials-manager/post-artifact";
import type { ArtifactKind, PresentedArtifact } from "@/lib/hermes/artifact-types";
import {
  artifactEditorMode,
  artifactUsesVisualHtmlEditor,
} from "@/lib/hermes/artifact-editor-types";
import ArtifactDocumentStudio from "./artifact-document-studio";
import ArtifactGenOfficeEditor from "./artifact-genoffice-editor";
import ArtifactSlidesEditor from "./artifact-slides-editor";
import ArtifactVvvebEditor from "./artifact-vvveb-editor";
import { dispatchArtifactAiEdit } from "./artifact-ai-edit";
import { subscribeToArtifactUpdates } from "@/lib/hermes/artifact-update-channel";
import {
  artifactLocalPath,
  fileExplorerControl,
  openInFileExplorer,
} from "@/lib/desktop-file-explorer";

export { ARTIFACT_AI_EDIT_EVENT } from "./artifact-ai-edit";

// The blueprint pulls in Wokwi's custom elements, which only exist in a
// browser, so it is loaded on demand rather than with every artifact view.
const HardwareBlueprintArtifact = dynamic(
  () => import("@/app/components/hardware/hardware-blueprint-artifact"),
  { ssr: false, loading: () => <ArtifactPreviewLoading /> },
);

// The CAD viewer pulls in three.js and a WebGL context, so it is loaded on
// demand rather than with every artifact view.
const ParametricCadArtifact = dynamic(
  () => import("@/app/components/cad/parametric-cad-artifact"),
  { ssr: false, loading: () => <ArtifactPreviewLoading /> },
);

// Imported GLB artifacts use the same local Three.js viewer as model
// attachments. Keeping it lazy means ordinary documents never initialize a
// WebGL renderer or download the glTF loader.
const ModelViewer = dynamic(
  () => import("@/app/components/cad/model-viewer"),
  { ssr: false, loading: () => <ArtifactPreviewLoading /> },
);

// The film player runs an animation loop over the storyboard and loads every
// frame image, so it is loaded on demand rather than with every artifact view.
const VimaxFilmArtifact = dynamic(
  () => import("@/app/components/vimax/vimax-film-artifact"),
  { ssr: false, loading: () => <ArtifactPreviewLoading /> },
);

// A Vox production carries a video, every poster and the whole beat map, so it
// is loaded on demand for the same reason the film player is.
const VoxProductionArtifact = dynamic(
  () => import("@/app/components/vox-director/vox-production-artifact"),
  {
    ssr: false,
    loading: () => (
      <ArtifactPreviewLoading />
    ),
  },
);

// A post artifact opens as the post studio, which brings the image picker and
// the ComfyUI panel with it — none of which the rest of the viewer needs, so it
// is loaded only when a post is actually opened.
const SocialsManagerPostArtifact = dynamic(
  () => import("@/app/components/hermes/socials-manager-post-artifact"),
  { ssr: false, loading: () => <ArtifactPreviewLoading /> },
);

// A gadget mounts its own sandbox frame and talks to the host bridge, so it is
// loaded only when one is actually opened. `inline-gadget` deliberately does not
// import from this module, so there is no cycle with the inline chat cards.
const InlineGadget = dynamic(() => import("@/app/components/hermes/inline-gadget"), {
  ssr: false,
  loading: () => <ArtifactPreviewLoading />,
});

// The Markdown editor is substantially heavier than the reading view, so only
// load it when the in-window editor is actually opened.
const MarkdownArtifactEditor = dynamic(
  () => import("@/app/artifacts/[artifactId]/markdown/markdown-artifact-editor"),
  {
    ssr: false,
    loading: () => (
      <ArtifactPreviewLoading label="Opening Markdown editor." />
    ),
  },
);

export const ARTIFACT_BROWSER_EVENT = "breadboard:artifact-event";
import { GARDEN_DOCUMENTS_CHANGED_EVENT } from "@/lib/garden-document-events";
export { GARDEN_DOCUMENTS_CHANGED_EVENT } from "@/lib/garden-document-events";

const ARTIFACTS_FOLDER = "artifacts";

/**
 * An even split: the artifact takes half, the conversation keeps half. The
 * floor is what a document still reads at before the dock stops being worth
 * opening — below it, on a narrow window, the dock covers the surface instead.
 */
const DOCK_WIDTH = "max(24rem, 50vw)";

// A surface can have two viewers mounted at once — the Artifacts archive owns
// one and the transcript's inline cards own another — so the width the shell
// gives up is reference counted. The last dock to close is the one that hands
// it back; without the count, closing either would leave the other one
// overlapping the app it had already made room in.
let openDocks = 0;

/**
 * Reserve the dock's width on the shell for as long as one is open. Only the
 * free-floating dock needs this: a dock that lives in a surface's own lane is
 * already taking up space there.
 */
function useReservedDockWidth(open: boolean, width: string): void {
  useEffect(() => {
    if (!open) return;
    const root = document.documentElement;
    openDocks += 1;
    root.dataset.artifactDock = "open";
    root.style.setProperty("--bb-artifact-dock-width", width);
    return () => {
      openDocks -= 1;
      if (openDocks > 0) return;
      delete root.dataset.artifactDock;
      root.style.removeProperty("--bb-artifact-dock-width");
    };
  }, [open, width]);
}

const kindLabels: Partial<Record<ArtifactKind, string>> = {
  audio: "Audio",
  code: "Code",
  data: "Data",
  diagram: "Diagram",
  document: "Document",
  folder: "Folder",
  unknown: "File",
  html: "Web page",
  image: "Image",
  markdown: "Markdown",
  model: "3D model",
  pdf: "PDF",
  presentation: "Presentation",
  spreadsheet: "Spreadsheet",
  text: "Text document",
  video: "Video",
};

function extensionLabel(filename: string): string {
  const extension = filename.match(/\.([a-z0-9]{1,12})$/i)?.[1];
  return extension ? extension.toUpperCase() : "FILE";
}

/** One-line "Markdown · MD" descriptor used under an artifact's title. */
export function artifactDescription(artifact: PresentedArtifact): string {
  if (isSpiceNetlistArtifact(artifact)) {
    return `${artifact.filename.toLowerCase().endsWith(".bbcir") ? "Circuit project" : "SPICE netlist"} · ${extensionLabel(artifact.filename)}`;
  }
  if (artifact.renderer === "interactive-visualizer") {
    return `${artifact.sourceSkill === "diagram-in-chat" ? "Diagram" : "Interactive model"} · ${extensionLabel(artifact.filename)}`;
  }
  if (artifact.renderer === "gadget") {
    const bindings = artifact.metadata?.bindings;
    const count = Array.isArray(bindings) ? bindings.length : 0;
    const writes =
      Array.isArray(bindings) &&
      bindings.some((binding) => (binding as { writable?: boolean })?.writable);
    return [
      "Gadget",
      count ? `${count} connection${count === 1 ? "" : "s"}` : "self-contained",
      // Worth saying on the card: it is the difference between a thing that
      // only shows you something and a thing that will ask to act.
      writes ? "asks before acting" : "read-only",
    ].join(" · ");
  }
  if (artifact.renderer === "hardware-blueprint") {
    return `Hardware blueprint · ${extensionLabel(artifact.filename)}`;
  }
  if (artifact.renderer === "parametric-cad") {
    const revision = artifact.metadata?.cadRevision;
    return `Parametric CAD${typeof revision === "number" ? ` · revision ${revision}` : ""}`;
  }
  if (artifact.renderer === "vimax-production") {
    const shots = artifact.metadata?.vimaxShotCount;
    const seconds = artifact.metadata?.vimaxDurationSeconds;
    return [
      "ViMax film",
      typeof shots === "number" ? `${shots} shot${shots === 1 ? "" : "s"}` : "",
      typeof seconds === "number" ? `${seconds}s` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (artifact.renderer === "vox-director-production") {
    const beats = artifact.metadata?.voxDirectorBeats;
    const seconds = artifact.metadata?.voxDirectorRuntimeSeconds;
    return [
      "Vox Director explainer",
      typeof beats === "number" ? `${beats} beat${beats === 1 ? "" : "s"}` : "",
      typeof seconds === "number" ? `${seconds}s` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (artifact.renderer === "socials-manager-post") {
    const network = artifact.metadata?.socialsManagerNetworkName;
    const scheduledAt = artifact.metadata?.socialsManagerScheduledAt;
    const characters = artifact.metadata?.characterCount;
    return [
      `${typeof network === "string" && network ? network : "Social"} post`,
      typeof scheduledAt === "string" && scheduledAt ? scheduledAt.replace("T", " ") : "",
      typeof characters === "number" ? `${characters} characters` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const kind = kindLabels[artifact.kind] ?? "Artifact";
  if (artifact.metadata?.importedFromUpload === true) return `Uploaded file · ${extensionLabel(artifact.filename)}`;
  if (artifact.kind === "folder" || artifact.renderer === "archive-file") {
    const count = artifact.metadata?.entryCount;
    return [
      artifact.kind === "folder" ? "Folder" : `Archive · ${extensionLabel(artifact.filename)}`,
      typeof count === "number" ? `${count} file${count === 1 ? "" : "s"}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  return `${kind} · ${extensionLabel(artifact.filename)}`;
}

const noopSubscribe = () => () => {};

/**
 * Whether this page can open a path in the system file explorer. False on
 * the server and in an ordinary browser; true only under the desktop bridge,
 * read after hydration so the first paint matches what the server sent.
 */
export function useFileExplorerAvailable(): boolean {
  return useSyncExternalStore(
    noopSubscribe,
    () => fileExplorerControl() !== null,
    () => false,
  );
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * What is inside a folder or archive artifact, with the way back to the
 * folder itself. The listing is the card's own metadata, so it opens without
 * unpacking anything; the button is only offered where a file explorer exists.
 */
function ArtifactEntriesView({
  artifact,
  explorerAvailable,
}: {
  artifact: PresentedArtifact;
  explorerAvailable: boolean;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  const entries = Array.isArray(artifact.metadata?.entries)
    ? (artifact.metadata.entries as Array<{ path?: unknown; byteSize?: unknown }>)
        .filter((entry) => typeof entry?.path === "string")
        .map((entry) => ({
          path: entry.path as string,
          byteSize: typeof entry.byteSize === "number" ? entry.byteSize : null,
        }))
    : [];
  const total = typeof artifact.metadata?.entryCount === "number"
    ? artifact.metadata.entryCount
    : entries.length;
  const location = artifactLocalPath(artifact.metadata);
  const isFolder = artifact.kind === "folder";
  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      {location ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--line)] bg-[var(--paper-strong)] px-3 py-2">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--ink-muted)]" title={location.path}>
            {location.path}
          </span>
          {explorerAvailable ? (
            <button
              type="button"
              className="neu-button rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs font-medium text-[var(--ink)]"
              onClick={() => {
                void openInFileExplorer(location).then((opened) => {
                  setNotice(opened ? null : "That folder no longer exists at this path. The ZIP below still has its contents.");
                });
              }}
            >
              {location.isFolder ? "Open folder" : "Show in folder"}
            </button>
          ) : null}
        </div>
      ) : null}
      {notice ? <p className="text-xs text-[var(--ink-muted)]">{notice}</p> : null}
      <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-[var(--line)] bg-[var(--paper-raised)]">
        {entries.length === 0 ? (
          <p className="p-3 text-sm text-[var(--ink-muted)]">
            {isFolder ? "This folder's listing is unavailable. Download the ZIP to see its contents." : "No listing is available for this archive. Download it to see its contents."}
          </p>
        ) : (
          <ul className="divide-y divide-[var(--line)]" aria-label={`Files in ${artifact.title}`}>
            {entries.map((entry) => (
              <li key={entry.path} className="flex items-center gap-3 px-3 py-1.5 text-sm">
                <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center text-[var(--botanical)] [&_svg]:h-4 [&_svg]:w-4 [&_svg]:stroke-current [&_svg]:[stroke-width:1.6]">
                  <ArtifactFileIcon kind={kindForEntryPath(entry.path)} />
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-[var(--ink)]" title={entry.path}>
                  {entry.path}
                </span>
                {entry.byteSize !== null ? (
                  <span className="shrink-0 text-xs text-[var(--ink-muted)]">{formatBytes(entry.byteSize)}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
      {total > entries.length ? (
        <p className="text-xs text-[var(--ink-muted)]">
          Showing {entries.length} of {total} files. Download the ZIP for the rest.
        </p>
      ) : null}
    </div>
  );
}

/** An icon for a listed entry, from its extension. Display only. */
function kindForEntryPath(entryPath: string): ArtifactKind {
  const extension = entryPath.toLowerCase().match(/\.([a-z0-9]{1,12})$/)?.[1] ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff"].includes(extension)) return "image";
  if (extension === "svg") return "diagram";
  if (["mp3", "wav", "flac", "ogg", "m4a", "aac"].includes(extension)) return "audio";
  if (["mp4", "mov", "webm", "mkv", "avi", "m4v"].includes(extension)) return "video";
  if (["csv", "tsv", "xlsx", "xls", "ods"].includes(extension)) return "spreadsheet";
  if (["json", "xml", "yaml", "yml", "toml", "ipynb"].includes(extension)) return "data";
  if (["pptx", "ppt", "odp"].includes(extension)) return "presentation";
  if (["html", "htm"].includes(extension)) return "html";
  if (["glb", "gltf", "stl", "obj", "3mf"].includes(extension)) return "model";
  if (["zip", "tar", "gz", "tgz", "7z", "rar"].includes(extension)) return "unknown";
  if (["md", "markdown"].includes(extension)) return "markdown";
  if (["pdf"].includes(extension)) return "pdf";
  if (["docx", "doc", "odt", "rtf"].includes(extension)) return "document";
  if (["txt", "log"].includes(extension)) return "text";
  return extension ? "code" : "text";
}

export function artifactUrl(
  artifact: PresentedArtifact,
  purpose: "preview" | "download",
): string {
  const query = new URLSearchParams({
    conversationId: artifact.conversationId,
    version: String(artifact.version),
  });
  return `/api/hermes/artifacts/${encodeURIComponent(artifact.id)}/${purpose}?${query}`;
}

/**
 * The full PDF viewer route used by artifact popups and their tab/window
 * actions. Published Garden PDFs retain their document route; generated PDFs
 * use the same reader as imported files, with editing gated by the page.
 */
export function artifactPdfHref(artifact: PresentedArtifact): string | null {
  if (artifact.kind !== "pdf") return null;
  const open = artifact.metadata?.gardenOpenPath;
  if (typeof open === "string" && open.startsWith("/gardens/")) return open;
  if (!artifact.previewAvailable || !artifact.conversationId) return null;
  const query = new URLSearchParams({
    conversationId: artifact.conversationId,
    version: String(artifact.version),
  });
  return `/artifacts/${encodeURIComponent(artifact.id)}/pdf?${query.toString()}`;
}

/**
 * Video artifacts open in Breadboard's full-page player. Clicking one used to
 * fall through to the generic viewer panel, and any route that handed the
 * frame the raw bytes landed in Chromium's media viewer instead of the app.
 */
export function artifactVideoHref(artifact: PresentedArtifact): string | null {
  if (artifact.kind !== "video") return null;
  const open = artifact.metadata?.gardenOpenPath;
  if (typeof open === "string" && open.startsWith("/gardens/")) return open;
  if (!artifact.previewAvailable || !artifact.conversationId) return null;
  const query = new URLSearchParams({
    conversationId: artifact.conversationId,
    version: String(artifact.version),
  });
  return `/artifacts/${encodeURIComponent(artifact.id)}/video?${query.toString()}`;
}

/** Dedicated editor route for Markdown source artifacts. */
export function artifactMarkdownEditorHref(
  artifact: PresentedArtifact,
): string | null {
  if (artifact.kind !== "markdown" || !artifact.conversationId) return null;
  if (!artifactEditorMode(artifact)) return null;
  const query = new URLSearchParams({
    conversationId: artifact.conversationId,
  });
  return `/artifacts/${encodeURIComponent(artifact.id)}/markdown?${query.toString()}`;
}

/** Deletes an artifact (and any garden note/asset it created) via the API. */
export async function deleteArtifactRequest(artifact: PresentedArtifact): Promise<void> {
  if (!artifact.conversationId) {
    throw new Error("This artifact cannot be deleted from here.");
  }
  const params = new URLSearchParams({ conversationId: artifact.conversationId });
  const response = await fetch(
    `/api/hermes/artifacts/${encodeURIComponent(artifact.id)}?${params}`,
    { method: "DELETE" },
  );
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(typeof body.error === "string" ? body.error : "Could not delete the artifact.");
  }
}

/** Marks an artifact with a palette color, or clears the mark with null. */
export async function highlightArtifactRequest(
  artifact: PresentedArtifact,
  highlight: string | null,
): Promise<void> {
  if (!artifact.conversationId) {
    throw new Error("This artifact cannot be highlighted from here.");
  }
  const params = new URLSearchParams({ conversationId: artifact.conversationId });
  const response = await fetch(
    `/api/hermes/artifacts/${encodeURIComponent(artifact.id)}?${params}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ highlight }),
    },
  );
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(typeof body.error === "string" ? body.error : "Could not highlight the artifact.");
  }
}

export function ArtifactArchiveIcon({
  className = "h-4 w-4",
}: {
  className?: string;
}) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      aria-hidden="true"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M4.75 7.75h14.5v10.5a1.5 1.5 0 0 1-1.5 1.5H6.25a1.5 1.5 0 0 1-1.5-1.5V7.75Z"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M3.75 4.25h16.5v3.5H3.75v-3.5Zm5.75 7.5h5"
      />
    </svg>
  );
}

export function ArtifactFileIcon({
  kind,
  renderer,
}: {
  kind: ArtifactKind;
  /** Distinguishes an archive from any other file the store cannot preview. */
  renderer?: string;
}) {
  if (kind === "folder") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M3.5 6.5A1.5 1.5 0 0 1 5 5h4.5l2 2H19a1.5 1.5 0 0 1 1.5 1.5V17A1.5 1.5 0 0 1 19 18.5H5A1.5 1.5 0 0 1 3.5 17v-10.5Z" />
        <path d="M3.5 10h17" />
      </svg>
    );
  }

  if (kind === "unknown" && renderer === "archive-file") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M4.5 7.5h15v10a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5v-10Z" />
        <path d="M3.5 4.5h17v3h-17v-3ZM10 11h4" />
      </svg>
    );
  }

  if (kind === "spreadsheet" || kind === "data") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="4" y="5" width="16" height="14" rx="1.5" />
        <path d="M4 10h16M10 10v9M15 10v9" />
      </svg>
    );
  }

  if (kind === "image") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="4" y="4" width="16" height="16" rx="2" />
        <circle cx="9" cy="9" r="1.5" />
        <path d="m6 17 4-4 3 3 2-2 3 3" />
      </svg>
    );
  }

  if (kind === "diagram") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
        <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
        <path d="M10.5 7.25H17v6.25M7.25 10.5V17h6.25" />
      </svg>
    );
  }

  if (kind === "code" || kind === "html") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="m8.5 8-4.5 4 4.5 4M15.5 8l4.5 4-4.5 4M13.5 5.5l-3 13" />
      </svg>
    );
  }

  if (kind === "audio") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M4.5 10.5v3M8.25 7.5v9M12 4.5v15M15.75 7.5v9M19.5 10.5v3" />
      </svg>
    );
  }

  if (kind === "video") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="4" y="5.5" width="16" height="13" rx="2" />
        <path d="m10.25 9.25 4.5 2.75-4.5 2.75Z" />
      </svg>
    );
  }

  if (kind === "presentation") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="4" y="4.5" width="16" height="11" rx="1.5" />
        <path d="M7.5 12.25 10.5 9l2 2 3.75-3.25M12 15.5v2.25M8 21l4-3.25L16 21" />
      </svg>
    );
  }

  if (kind === "model") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M12 3 4.5 7.25v9.5L12 21l7.5-4.25v-9.5L12 3Z" />
        <path d="M4.5 7.25 12 11.5l7.5-4.25M12 11.5V21" />
      </svg>
    );
  }

  if (kind === "gadget") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M4 8h3M11 8h9M4 16h9M17 16h3" />
        <circle cx="9" cy="8" r="2" />
        <circle cx="15" cy="16" r="2" />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M7 3.5h7l4 4V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
      <path d="M14 3.5V8h4M9 12h6M9 15h6M9 18h4" />
    </svg>
  );
}

const TEXTUAL_KINDS: ArtifactKind[] = ["markdown", "text", "code", "data"];
const DOCUMENT_VIEWER_KINDS: ArtifactKind[] = ["markdown", "pdf"];

function ArtifactDocumentViewport({ children }: { children: ReactNode }) {
  return (
    <div
      className="artifact-document-viewport h-full min-h-[30rem] overflow-auto bg-[var(--neu-surface-pressed)] p-3 sm:p-5"
      data-artifact-document-viewer
    >
      {children}
    </div>
  );
}

/**
 * OfficeCLI snapshots are real paper-sized pages. Keep that geometry, but fit
 * each page to the dock and let the dock own vertical scrolling. If the iframe
 * keeps its own scrollport, a document gets a second vertical scrollbar plus
 * a horizontal one for the unscaled 612pt page.
 */
function ArtifactOfficeDocumentFrame({
  src,
  title,
  onReady,
  onError,
}: {
  src: string;
  title: string;
  onReady: () => void;
  onError: () => void;
}) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [contentHeight, setContentHeight] = useState<number | null>(null);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let disposed = false;

    const fitPages = () => {
      if (disposed) return;
      const previewDocument = frame.contentDocument;
      const previewWindow = frame.contentWindow;
      if (!previewDocument?.body || !previewWindow) return;

      // This is a same-origin, authenticated preview. The iframe is expanded
      // to its full document height below, so scroll belongs to the artifact
      // surface rather than to a nested frame.
      previewDocument.documentElement.style.overflow = "hidden";
      previewDocument.body.style.overflow = "hidden";
      previewDocument.body.style.maxWidth = "100%";

      const bodyStyle = previewWindow.getComputedStyle(previewDocument.body);
      const horizontalPadding =
        (Number.parseFloat(bodyStyle.paddingLeft) || 0) +
        (Number.parseFloat(bodyStyle.paddingRight) || 0);
      const availableWidth = Math.max(1, frame.clientWidth - horizontalPadding);

      previewDocument
        .querySelectorAll<HTMLElement>(".page-wrapper")
        .forEach((wrapper) => {
          const page = wrapper.querySelector<HTMLElement>(".page");
          if (!page || page.style.display === "none") return;
          const pageWidth = page.offsetWidth;
          const pageHeight = page.offsetHeight;
          const scale = pageWidth > 0 ? Math.min(availableWidth / pageWidth, 1) : 1;

          page.style.transformOrigin = "left top";
          page.style.transform = `scale(${scale})`;
          wrapper.style.width = `${pageWidth * scale}px`;
          wrapper.style.height = `${pageHeight * scale}px`;
          // A transform shrinks the paint but not the element's layout box.
          // Clipping that original box is what removes horizontal overflow.
          wrapper.style.overflow = "hidden";
        });

      const nextHeight = Math.ceil(
        Math.max(
          previewDocument.body.scrollHeight,
          previewDocument.documentElement.scrollHeight,
        ),
      );
      setContentHeight((current) =>
        current !== null && Math.abs(current - nextHeight) < 2
          ? current
          : nextHeight,
      );
    };

    const onLoad = () => {
      fitPages();
      void frame.contentDocument?.fonts?.ready.then(fitPages).catch(() => undefined);
    };
    frame.addEventListener("load", onLoad);

    const resizeObserver = new ResizeObserver(fitPages);
    resizeObserver.observe(frame);
    fitPages();

    return () => {
      disposed = true;
      frame.removeEventListener("load", onLoad);
      resizeObserver.disconnect();
    };
  }, [src]);

  return (
    <iframe
      ref={frameRef}
      title={title}
      sandbox="allow-same-origin"
      allow=""
      referrerPolicy="no-referrer"
      src={src}
      onLoad={onReady}
      onError={onError}
      style={contentHeight === null ? undefined : { height: contentHeight }}
      className="block min-h-[26rem] w-full border-0 bg-[var(--neu-surface-pressed)]"
      data-artifact-office-preview
    />
  );
}

interface ArtifactViewerProps {
  artifact: PresentedArtifact | null;
  onClose: () => void;
  /** Open the local image studio for raster artifacts. */
  onEditImage?: (artifact: PresentedArtifact) => void;
  /** Start an image for a text-based artifact, such as a social post caption. */
  onCreateImage?: (artifact: PresentedArtifact) => void;
  /** Open the video studio. Offered for every video artifact, whoever made it. */
  onEditVideo?: (artifact: PresentedArtifact) => void;
  /** Refresh archive/card state after the editor creates a new version. */
  onUpdated?: (artifact: PresentedArtifact) => void;
}

/**
 * Reading view for a single artifact, docked down the right-hand edge beside
 * the chat that made it rather than thrown over the app as a modal — an
 * artifact is something you read *while* you keep talking about it, and a
 * dialog that blocks the conversation is the wrong shape for that. Markdown
 * renders through the same pipeline as chat messages, so a generated `.md`
 * file reads as a document, not as raw source dumped into a browser tab.
 */
export default function ArtifactViewer({
  artifact,
  onClose,
  onEditImage,
  onCreateImage,
  onEditVideo,
  onUpdated,
}: ArtifactViewerProps) {
  // Keyed by URL and renderer so switching artifacts never flashes stale text and we
  // avoid resetting state synchronously inside the effect (cascading renders).
  const [preview, setPreview] = useState<ArtifactTextPreview | null>(null);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [gardenSave, setGardenSave] = useState<{
    artifactId: string;
    status: "adding" | "added" | "error";
    message?: string;
  } | null>(null);
  const interactiveFrameRef = useRef<HTMLIFrameElement | null>(null);
  const [interactiveHeight, setInteractiveHeight] = useState(620);
  // Expanded is a property of the dock, not of any one renderer: whatever the
  // body happens to be — a document, an image, a gadget's frame — it is the
  // panel around it that grows to the whole window, so every kind gets the
  // same button and the same result.
  const [expanded, setExpanded] = useState(false);
  const [editingDocument, setEditingDocument] = useState(false);
  const [markdownEditorOpen, setMarkdownEditorOpen] = useState(false);

  // A parametric CAD manifest is JSON, which the textual branch would otherwise
  // dump as raw text; its own renderer needs that same text, so it is fetched
  // as textual content and handed to the viewer rather than printed.
  const spiceNetlist = artifact ? isSpiceNetlistArtifact(artifact) : false;
  const isTextual = artifact && !spiceNetlist
    ? TEXTUAL_KINDS.includes(artifact.kind) ||
      (artifact.kind === "spreadsheet" &&
        artifact.mimeType.startsWith("text/"))
    : false;
  const usesDocumentViewer = artifact
    ? DOCUMENT_VIEWER_KINDS.includes(artifact.kind)
    : false;
  const previewUrl = artifact ? artifactUrl(artifact, "preview") : "";
  const downloadUrl = artifact ? artifactUrl(artifact, "download") : "";
  const interactive = artifact?.renderer === "interactive-visualizer";
  const hardwareBlueprint = artifact?.renderer === "hardware-blueprint";
  const parametricCad = artifact?.renderer === "parametric-cad";
  const modelFile = artifact?.renderer === "model-file";
  const vimaxFilm = artifact?.renderer === "vimax-production";
  const voxProduction = artifact?.renderer === "vox-director-production";
  const socialsPost = artifact?.renderer === "socials-manager-post";
  const isGadget = artifact?.renderer === "gadget";
  const isRaster = artifact?.kind === "image" || artifact?.kind === "diagram";
  const artifactId = artifact?.id ?? "";
  const artifactVersion = artifact?.version ?? 0;
  const editorMode = artifact ? artifactEditorMode(artifact) : null;
  const usesVvvebEditor = artifact ? artifactUsesVisualHtmlEditor(artifact) : false;
  const usesGenOfficeEditor = artifact
    ? artifact.renderer === "document-file" && artifact.filename.toLowerCase().endsWith(".docx")
    : false;
  const usesGenOfficeFallbackPreview = Boolean(
    usesGenOfficeEditor && artifact?.downloadAvailable && !artifact.previewAvailable,
  );
  // A .pptx edits in GenOffice Slides, the editor Spaces opens for decks, not
  // in the generic block list every other Office file falls back to.
  const usesSlidesEditor = Boolean(
    artifact &&
      artifact.status === "ready" &&
      artifact.filename.toLowerCase().endsWith(".pptx") &&
      artifact.downloadAvailable,
  );
  // A .pptx with no stored HTML snapshot is drawn slide by slide on the
  // server from the file itself, so it never lands on "no inline preview".
  const usesPptxRenderedPreview = Boolean(
    artifact &&
      artifact.filename.toLowerCase().endsWith(".pptx") &&
      artifact.downloadAvailable &&
      !artifact.previewAvailable,
  );
  const pdfEditorHref = artifact ? artifactPdfHref(artifact) : null;
  const markdownEditorHref = artifact ? artifactMarkdownEditorHref(artifact) : null;
  // A produced file remembers where it came from; on the desktop that place
  // can be opened. The folder body carries its own button, so the header only
  // offers one for a single file.
  const explorerAvailable = useFileExplorerAvailable();
  const localPath = artifact && artifact.kind !== "folder" && artifact.renderer !== "archive-file"
    ? artifactLocalPath(artifact.metadata)
    : null;
  const interactiveChannel = useMemo(
    () => interactive && artifactId
      ? `${artifactId}:${artifactVersion}:${globalThis.crypto?.randomUUID?.() ?? Date.now()}`
      : "",
    [artifactId, artifactVersion, interactive],
  );
  const interactivePreviewUrl = interactive
    ? `${previewUrl}&channel=${encodeURIComponent(interactiveChannel)}`
    : previewUrl;

  // A surface that hosts the dock in its own layout (the Terminal) hands down
  // the lane to open in; one that does not (a full-page Garden) gets the dock
  // pinned to the viewport instead, and gives up the width for it.
  const dockHost = useArtifactDockHost();
  // An expanded dock covers the app outright, so there is no width beside it to
  // reserve — the shell takes its own back until the panel shrinks again.
  useReservedDockWidth(Boolean(artifact) && !dockHost && !expanded, DOCK_WIDTH);

  // Opening a different artifact starts it at the size the surface intended.
  useEffect(() => {
    setExpanded(false);
    setEditingDocument(false);
    setMarkdownEditorOpen(false);
  }, [artifactId]);

  useEffect(() => subscribeToArtifactUpdates((updated) => {
    if (updated.id === artifactId) onUpdated?.(updated);
  }), [artifactId, onUpdated]);

  // While expanded the panel is the window, so Escape shrinks it rather than
  // closing the artifact outright. The listener captures so a surface that
  // closes its own overlays on Escape does not act on the same keystroke.
  useEffect(() => {
    if (!expanded || markdownEditorOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setExpanded(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [expanded, markdownEditorOpen]);

  const needsTextPreview = isTextual && Boolean(artifact?.previewAvailable);
  const renderer = artifact?.renderer ?? "";
  useEffect(() => {
    if (!needsTextPreview) return;
    const controller = new AbortController();
    const fail = () => {
      if (controller.signal.aborted) return;
      setPreview({ url: previewUrl, renderer, text: null, parser: null });
      controller.abort();
    };
    const timeout = window.setTimeout(fail, 20_000);
    void readArtifactTextPreview(previewUrl, renderer, controller.signal)
      .then(result => {
        if (!controller.signal.aborted) setPreview(result);
      })
      .catch(fail)
      .finally(() => window.clearTimeout(timeout));
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [needsTextPreview, previewUrl, renderer, previewAttempt]);

  const resolved = preview?.url === previewUrl && preview.renderer === renderer ? preview : null;
  const parser = resolved?.parser;
  const text = resolved?.text ?? null;
  const loading = needsTextPreview && resolved === null;
  const generatingPreview = artifact && !artifact.previewAvailable && artifact.status !== "ready" && artifact.status !== "draft";
  const previewTextReveal = useLoadingTextReveal(loading || Boolean(generatingPreview));
  const readingMinutes = useMemo(
    () => artifact?.kind === "markdown" && text !== null
      ? markdownReadingMinutes(text)
      : null,
    [artifact?.kind, text],
  );

  // A stored blueprint is validated before it renders: a design that no longer
  // matches its schema must say so rather than render half a circuit.
  const blueprint = useMemo((): { design: HardwareDesign } | { error: string } | null => {
    if (parser?.renderer !== "hardware-blueprint" || text === null) return null;
    const parseStoredDesign = parser.parse;
    try {
      const parsed = parseStoredDesign(JSON.parse(text) as unknown);
      return parsed.ok ? { design: parsed.value } : { error: parsed.error };
    } catch {
      return { error: "This blueprint's stored data could not be read." };
    }
  }, [parser, text]);

  // Same contract for a CAD design: the stored manifest is validated before it
  // renders, so a design written by an older build says so rather than showing
  // an empty viewer that still looks authoritative.
  const cadDesign = useMemo((): { design: ParametricCADArtifact } | { error: string } | null => {
    if (parser?.renderer !== "parametric-cad" || text === null) return null;
    const parseStoredCadArtifact = parser.parse;
    try {
      const parsed = parseStoredCadArtifact(JSON.parse(text) as unknown);
      return parsed.ok ? { design: parsed.value } : { error: parsed.error };
    } catch {
      return { error: "This CAD design's stored data could not be read." };
    }
  }, [parser, text]);

  // And for a film: a production written by an older build says so rather than
  // playing an empty animatic.
  const film = useMemo((): { production: VimaxProduction } | { error: string } | null => {
    if (parser?.renderer !== "vimax-production" || text === null) return null;
    const parseStoredProduction = parser.parse;
    try {
      const parsed = parseStoredProduction(JSON.parse(text) as unknown);
      return parsed.ok ? { production: parsed.value } : { error: parsed.error };
    } catch {
      return { error: "This film's stored data could not be read." };
    }
  }, [parser, text]);

  // And for a Vox production, for the same reason: a document this viewer
  // cannot vouch for must not open as a film that looks finished.
  const voxFilm = useMemo((): { production: VoxProduction } | { error: string } | null => {
    if (parser?.renderer !== "vox-director-production" || text === null) return null;
    const parseStoredVoxProduction = parser.parse;
    try {
      const parsed = parseStoredVoxProduction(JSON.parse(text) as unknown);
      return parsed.ok ? { production: parsed.value } : { error: parsed.error };
    } catch {
      return { error: "This production's stored data could not be read." };
    }
  }, [parser, text]);

  // And for a post: the studio is opened over what the artifact stored, so a
  // document it cannot vouch for must not become an editor.
  const post = useMemo((): { stored: SocialsPostDocument } | { error: string } | null => {
    if (parser?.renderer !== "socials-manager-post" || text === null) return null;
    const parseStoredSocialsPost = parser.parse;
    try {
      const parsed = parseStoredSocialsPost(JSON.parse(text) as unknown);
      return parsed.ok ? { stored: parsed.value } : { error: parsed.error };
    } catch {
      return { error: "This post's stored data could not be read." };
    }
  }, [parser, text]);

  useEffect(() => {
    if (!artifact) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !markdownEditorOpen) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [artifact, markdownEditorOpen, onClose]);

  useEffect(() => {
    if (!interactive || !interactiveChannel) return;
    const ownedFrame = interactiveFrameRef.current;
    const protocol = "breadboard:interactive-visualizer:v1";
    const theme = () => {
      const explicitTheme = document.documentElement.dataset.theme;
      if (explicitTheme === "light" || explicitTheme === "dark") {
        return explicitTheme;
      }
      if (document.documentElement.classList.contains("dark")) return "dark";
      if (document.documentElement.classList.contains("light")) return "light";
      return window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
    };
    const sendTheme = () => {
      interactiveFrameRef.current?.contentWindow?.postMessage({
        protocol,
        type: "host-theme",
        channel: interactiveChannel,
        theme: theme(),
      }, "*");
    };
    const onMessage = (event: MessageEvent) => {
      const frame = interactiveFrameRef.current;
      const data = event.data as Record<string, unknown> | null;
      if (
        !frame ||
        event.source !== frame.contentWindow ||
        event.origin !== "null" ||
        !data ||
        data.protocol !== protocol ||
        data.channel !== interactiveChannel
      ) return;
      if (data.type === "ready") sendTheme();
      if (data.type === "ready" || data.type === "resize") {
        const height = Number(data.height);
        if (Number.isFinite(height)) setInteractiveHeight(Math.max(440, Math.min(900, height)));
      }
    };
    const observer = new MutationObserver(sendTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme"],
    });
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", sendTheme);
    window.addEventListener("message", onMessage);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", sendTheme);
      window.removeEventListener("message", onMessage);
      ownedFrame?.contentWindow?.postMessage({
        protocol,
        type: "host-dispose",
        channel: interactiveChannel,
      }, "*");
    };
  }, [interactive, interactiveChannel]);

  if (!artifact) return null;

  const activeGardenSave = gardenSave?.artifactId === artifact.id ? gardenSave : null;
  const canAddToGarden = artifact.kind === "markdown" && Boolean(artifact.gardenId);
  const canCreateImage =
    artifact.sourceHermesTool === "socials_manager_draft" &&
    (artifact.kind === "text" || artifact.kind === "markdown") &&
    Boolean(onCreateImage);

  const actionButton =
    "neu-button shrink-0 rounded-lg border border-[var(--line)] bg-[var(--paper-strong)] px-3 py-1.5 text-xs font-medium text-[var(--ink-heading)] transition-colors hover:bg-[var(--paper-raised)] disabled:cursor-not-allowed disabled:opacity-60";

  async function addToGarden() {
    if (!artifact || !artifact.gardenId || artifact.kind !== "markdown") return;
    if (activeGardenSave?.status === "adding" || activeGardenSave?.status === "added") return;

    setGardenSave({ artifactId: artifact.id, status: "adding" });
    try {
      let markdown = text;
      if (markdown === null) {
        const previewResponse = await fetch(previewUrl, { cache: "no-store" });
        if (!previewResponse.ok) throw new Error("The Markdown preview could not be read.");
        markdown = await previewResponse.text();
      }

      const response = await fetch("/api/documents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clusterSlug: artifact.gardenId,
          title: artifact.title,
          content: markdown,
          folder: ARTIFACTS_FOLDER,
          tags: ["artifact"],
          authorship: "ai-written",
        }),
      });
      const result = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        slug?: string;
        error?: string;
      };
      if (!response.ok || !result.success) {
        throw new Error(result.error ?? "The artifact could not be added to the Garden.");
      }

      setGardenSave({ artifactId: artifact.id, status: "added" });
      window.dispatchEvent(new CustomEvent(GARDEN_DOCUMENTS_CHANGED_EVENT, {
        detail: {
          gardenId: artifact.gardenId,
          folder: ARTIFACTS_FOLDER,
          slug: result.slug ?? null,
        },
      }));
    } catch (error) {
      setGardenSave({
        artifactId: artifact.id,
        status: "error",
        message: error instanceof Error ? error.message : "The artifact could not be added to the Garden.",
      });
    }
  }

  function renderBody() {
    if (!artifact) return null;
    if (artifact.status === "failed" || artifact.error) {
      return (
        <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">
          {artifact.error?.message ?? "This artifact failed to generate."}
        </p>
      );
    }
    if (editingDocument && usesSlidesEditor) {
      return (
        <ArtifactSlidesEditor
          key={artifact.id}
          artifact={artifact}
          onSaved={(saved) => onUpdated?.(saved)}
        />
      );
    }
    if (editingDocument && editorMode && editorMode !== "pdf") {
      if (usesVvvebEditor) {
        return (
          <ArtifactVvvebEditor
            key={artifact.id}
            artifact={artifact}
            onSaved={(saved) => onUpdated?.(saved)}
          />
        );
      }
      if (usesGenOfficeEditor) {
        return (
          <ArtifactGenOfficeEditor
            key={artifact.id}
            artifact={artifact}
            onSaved={(saved) => onUpdated?.(saved)}
          />
        );
      }
      return (
        <ArtifactDocumentStudio
          artifact={artifact}
          onSaved={(saved) => onUpdated?.(saved)}
          onAskAi={(saved, prompt) => {
            dispatchArtifactAiEdit({ artifact: saved, prompt });
            onClose();
          }}
        />
      );
    }
    if (usesGenOfficeFallbackPreview) {
      return (
        <ArtifactGenOfficeEditor
          key={`${artifact.id}:${artifact.version}:preview`}
          artifact={artifact}
          mode="preview"
        />
      );
    }
    // Old .cir artifacts were stored as binary downloads. Their authorized
    // download endpoint supplies the same text without rewriting stored history.
    if (spiceNetlist && (artifact.previewAvailable || artifact.downloadAvailable)) {
      return <ArtifactNetlistViewer
        key={`${artifact.id}:${artifact.version}`}
        sourceUrl={artifact.previewAvailable ? previewUrl : downloadUrl}
        filename={artifact.filename}
      />;
    }
    // Folder listings come from metadata, not a stored preview file. Imported
    // folders and archives therefore legitimately have previewAvailable=false.
    if (artifact.kind === "folder" || artifact.renderer === "archive-file") {
      return <ArtifactEntriesView key={`${artifact.id}:${artifact.version}`} artifact={artifact} explorerAvailable={explorerAvailable} />;
    }
    if (usesPptxRenderedPreview && artifact.status === "ready") {
      const renderedUrl = `${previewUrl}&render=pptx`;
      return (
        <ArtifactPreviewSurface key={renderedUrl}>{(ready, failed) => (
        <iframe
          title={`${artifact.title} preview`}
          sandbox="allow-scripts"
          allow=""
          referrerPolicy="no-referrer"
          src={renderedUrl}
          onLoad={ready}
          onError={failed}
          className="h-full min-h-[32rem] w-full border-0 bg-[var(--paper-strong)]"
        />
        )}</ArtifactPreviewSurface>
      );
    }
    if (!artifact.previewAvailable) {
      if (artifact.status === "draft") {
        return (
          <div className="flex h-full min-h-40 items-center justify-center text-sm text-[var(--ink-muted)]">
            Draft saved. A preview will be available when it is finalized.
          </div>
        );
      }
      if (artifact.status !== "ready") return <ArtifactPreviewLoading label="Generating preview." />;
      return (
        <div ref={previewTextReveal} className="flex h-full min-h-40 items-center justify-center text-sm text-[var(--ink-muted)]">
          No inline preview is available for this format. Use Download to open it.
        </div>
      );
    }
    // A gadget renders as the running app plus its approval queue, exactly as
    // it does inline. Its stored source is JSON, so the default textual preview
    // would show the user their own gadget's source code instead of the gadget.
    if (isGadget) {
      return <InlineGadget artifact={artifact} />;
    }
    if (isTextual && resolved?.text === null) {
      return <p ref={previewTextReveal} role="alert" className="flex items-center gap-2 p-3 text-sm text-[var(--ink-muted)]">
        Preview could not be loaded.
        <button type="button" className="underline" onClick={() => { setPreview(null); setPreviewAttempt(value => value + 1); }}>Retry</button>
      </p>;
    }
    if (loading) return <ArtifactPreviewLoading />;
    if (hardwareBlueprint) {
      if (loading || blueprint === null) {
        return <ArtifactPreviewLoading />;
      }
      if ("error" in blueprint) {
        return (
          <p ref={previewTextReveal} className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{blueprint.error}</p>
        );
      }
      return <HardwareBlueprintArtifact design={blueprint.design} />;
    }
    if (parametricCad) {
      if (loading || cadDesign === null) {
        return <ArtifactPreviewLoading />;
      }
      if ("error" in cadDesign) {
        return <p ref={previewTextReveal} className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{cadDesign.error}</p>;
      }
      return (
        <ParametricCadArtifact
          key={`${cadDesign.design.projectId}:${cadDesign.design.revision}`}
          design={cadDesign.design}
          conversationId={artifact.conversationId}
        />
      );
    }
    if (modelFile) {
      return (
        <div className="h-full min-h-[32rem] overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper-strong)]">
          <ModelViewer
            source={previewUrl}
            format="glb"
            presentation="asset"
            upAxis="y"
            gridUnit="units"
          />
        </div>
      );
    }
    if (vimaxFilm) {
      if (loading || film === null) {
        return <ArtifactPreviewLoading />;
      }
      if ("error" in film) {
        return <p ref={previewTextReveal} className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{film.error}</p>;
      }
      return (
        <VimaxFilmArtifact
          production={film.production}
          conversationId={artifact.conversationId}
        />
      );
    }
    if (voxProduction) {
      if (loading || voxFilm === null) {
        return <ArtifactPreviewLoading />;
      }
      if ("error" in voxFilm) {
        return <p ref={previewTextReveal} className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{voxFilm.error}</p>;
      }
      return (
        <VoxProductionArtifact
          production={voxFilm.production}
          conversationId={artifact.conversationId}
        />
      );
    }
    if (socialsPost) {
      if (loading || post === null) {
        return <ArtifactPreviewLoading />;
      }
      if ("error" in post) {
        return <p ref={previewTextReveal} className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{post.error}</p>;
      }
      return <SocialsManagerPostArtifact stored={post.stored} artifact={artifact} />;
    }
    if (artifact.kind === "markdown") {
      if (text === null) return <p className="text-sm text-[var(--ink-muted)]">Preview unavailable.</p>;
      return (
        <ArtifactDocumentViewport>
          <article
            aria-label={`${artifact.title} Markdown preview`}
            className="artifact-document-page mx-auto min-h-full w-full max-w-[54rem] rounded-lg border border-[var(--line)] bg-[var(--paper-raised)] px-6 py-7 text-[var(--ink)] shadow-[0_8px_24px_rgba(28,45,36,0.10)] sm:px-10 sm:py-9"
          >
            <div ref={previewTextReveal}><ChatMarkdown content={text} /></div>
          </article>
        </ArtifactDocumentViewport>
      );
    }
    if (isTextual) {
      return (
        <pre ref={previewTextReveal} className="whitespace-pre-wrap break-words rounded-lg bg-[var(--paper-strong)] p-3 text-xs text-[var(--ink)]">
          {text ?? "Preview unavailable."}
        </pre>
      );
    }
    if (isRaster) {
      return (
        <ArtifactPreviewSurface key={previewUrl}>{(ready, failed) => (
        <div className="flex h-full min-h-0 items-center justify-center">
          {/* eslint-disable-next-line @next/next/no-img-element -- auth-scoped blob from our API, not a next/image source */}
          <img
            src={previewUrl}
            onLoad={ready}
            onError={failed}
            alt={artifact.title}
            className="max-h-full max-w-full rounded-lg border border-[var(--line)] object-contain shadow-lg"
          />
        </div>
        )}</ArtifactPreviewSurface>
      );
    }
    if (artifact.kind === "audio") {
      return (
        <ArtifactPreviewSurface key={previewUrl}>{(ready, failed) => (
        <div className="flex min-h-56 items-center justify-center rounded-xl bg-[var(--paper-strong)] p-6">
          <ReclaimingAudio
            controls
            preload="metadata"
            src={previewUrl}
            onLoadedMetadata={ready}
            onError={failed}
            className="w-full max-w-xl"
          >
            Your browser cannot preview this audio file.
          </ReclaimingAudio>
        </div>
        )}</ArtifactPreviewSurface>
      );
    }
    if (artifact.kind === "video") {
      return (
        <ArtifactPreviewSurface key={previewUrl}>{(ready, failed) => (
        <BreadboardVideoPlayer
          src={previewUrl}
          title={artifact.title}
          onReady={ready}
          onError={failed}
          className="mx-auto max-h-[70vh]"
        />
        )}</ArtifactPreviewSurface>
      );
    }
    if (artifact.kind === "pdf") {
      return (
        <ArtifactDocumentViewport>
          <ArtifactPreviewSurface key={previewUrl}>{(ready, failed) => (
          <iframe
            title={`${artifact.title} PDF preview`}
            src={previewUrl}
            onLoad={ready}
            onError={failed}
            className="mx-auto h-full min-h-[30rem] w-full max-w-[64rem] rounded-lg border border-[var(--line)] bg-[var(--paper-raised)] shadow-[0_8px_24px_rgba(28,45,36,0.10)]"
          />
          )}</ArtifactPreviewSurface>
        </ArtifactDocumentViewport>
      );
    }
    if (interactive) {
      return (
        <ArtifactPreviewSurface key={interactivePreviewUrl}>{(ready, failed) => (
        <iframe
          key={interactivePreviewUrl}
          ref={interactiveFrameRef}
          title={`${artifact.title} interactive visualization`}
          sandbox="allow-scripts"
          allow=""
          referrerPolicy="no-referrer"
          src={interactivePreviewUrl}
          onLoad={ready}
          onError={failed}
          style={{ height: interactiveHeight }}
          className="min-h-[28rem] w-full rounded-xl border border-[var(--line)] bg-[var(--paper-raised)]"
        />
        )}</ArtifactPreviewSurface>
      );
    }
    if (
      artifact.kind === "html" ||
      artifact.kind === "document" ||
      (artifact.kind === "presentation" &&
        artifact.mimeType.startsWith("text/html")) ||
      // Imported .pptx/.xlsx files carry no inline preview by themselves, but
      // an office import can attach a pre-rendered HTML snapshot; when one
      // exists the preview route serves it as text/html.
      ((artifact.kind === "presentation" || artifact.kind === "spreadsheet") &&
        artifact.previewAvailable)
    ) {
      // A Bolt Slides deck is a React app rather than a static page: framed
      // with scripts off it renders an empty document, which reads as a broken
      // artifact. It gets the same frame every other generated interactive page
      // here gets — scripts on, same-origin off — and nothing else does, so a
      // plain HTML artifact stays inert.
      const liveDeck = artifact.metadata?.boltSlidesDeck === true;
      return artifact.kind === "document" ? (
        <ArtifactPreviewSurface key={previewUrl}>{(ready, failed) => (
        <ArtifactOfficeDocumentFrame
          key={previewUrl}
          title={`${artifact.title} preview`}
          src={previewUrl}
          onReady={ready}
          onError={failed}
        />
        )}</ArtifactPreviewSurface>
      ) : (
        <ArtifactPreviewSurface key={previewUrl}>{(ready, failed) => (
        <iframe
          title={`${artifact.title} preview`}
          sandbox={liveDeck ? "allow-scripts" : ""}
          allow=""
          referrerPolicy="no-referrer"
          src={previewUrl}
          onLoad={ready}
          onError={failed}
          className="h-full min-h-[26rem] w-full rounded-lg border border-[var(--line)]"
        />
        )}</ArtifactPreviewSurface>
      );
    }
    return (
      <p className="text-sm text-[var(--ink-muted)]">
        No preview is available for this artifact. Use Download to open it.
      </p>
    );
  }

  const panelSurface =
    "flex min-h-0 flex-col overflow-hidden border-l border-[var(--line)] bg-[var(--paper-surface)] text-[var(--ink)]";
  const panelClass = expanded
    ? // Expanded, the panel stops being a dock beside the app and becomes a
      // popup over it — the lightbox an image opens in: same header and
      // controls, an X in the top-right corner, the app dimmed behind it.
      `bb-artifact-dock bb-artifact-dock-expanded relative h-full w-full max-w-[120rem] ${panelSurface}`
    : dockHost
      ? // In a surface's own lane the split is the lane's business: the
        // panel simply fills it.
        `bb-artifact-dock h-full w-full ${panelSurface}`
      : `bb-artifact-dock bb-artifact-dock-floating fixed inset-y-0 right-0 z-[70] w-full lg:w-[var(--bb-artifact-dock-width)] ${panelSurface}`;

  const panel = (
      <aside
        style={
          dockHost || expanded
            ? undefined
            : ({ "--bb-artifact-dock-width": DOCK_WIDTH } as CSSProperties)
        }
        className={panelClass}
        // In a lane the panel is part of the surface, not a window over it.
        role={dockHost && !expanded ? undefined : "dialog"}
        aria-label={artifact.title}
      >
        {/* The dock is narrower than the dialog it replaces, so the actions
            wrap under the title rather than squeezing it out of the row. */}
        <header className="flex flex-wrap items-center gap-2 border-b border-[var(--line)] px-5 py-3">
          <div className="min-w-[12rem] flex-1">
            <p className="flex min-w-0 items-baseline gap-1.5 text-sm font-semibold text-[var(--ink-heading)]">
              <span className="truncate" title={artifact.title}>{artifact.title}</span>
              {readingMinutes !== null ? (
                <span className="shrink-0 whitespace-nowrap text-xs font-normal text-[var(--ink-muted)]" title="Estimated reading time">
                  <span aria-hidden="true">· </span>{readingMinutes} min read
                </span>
              ) : null}
            </p>
            <p className="truncate text-xs text-[var(--ink-muted)]">
              {artifactDescription(artifact)} · {artifact.filename}
            </p>
          </div>
          {canAddToGarden ? (
            <button
              type="button"
              className={actionButton}
              onClick={() => void addToGarden()}
              disabled={activeGardenSave?.status === "adding" || activeGardenSave?.status === "added"}
              title={activeGardenSave?.status === "added" ? "Saved in the artifacts folder" : undefined}
            >
              {activeGardenSave?.status === "adding"
                ? "Adding."
                : activeGardenSave?.status === "added"
                  ? "Added to garden"
                  : "Add to garden"}
            </button>
          ) : null}
          {artifact.kind === "video" && onEditVideo ? (
            <button
              type="button"
              className={actionButton}
              onClick={() => onEditVideo(artifact)}
            >
              Edit video
            </button>
          ) : null}
          {artifact.kind === "image" && onEditImage ? (
            <button
              type="button"
              className={actionButton}
              onClick={() => onEditImage(artifact)}
            >
              Edit image
            </button>
          ) : null}
          {canCreateImage && onCreateImage ? (
            <button
              type="button"
              className={actionButton}
              onClick={() => onCreateImage(artifact)}
            >
              Create image
            </button>
          ) : null}
          {editorMode === "pdf" && pdfEditorHref ? (
            <a href={pdfEditorHref} className={actionButton}>
              Edit PDF
            </a>
          ) : markdownEditorHref ? (
            <button
              type="button"
              className={actionButton}
              onClick={() => setMarkdownEditorOpen(true)}
              aria-label={`Edit ${artifact.title}`}
            >
              Edit
            </button>
          ) : editorMode || usesSlidesEditor ? (
            <button
              type="button"
              className={actionButton}
              onClick={() => {
                const next = !editingDocument;
                setEditingDocument(next);
                if (next && (usesGenOfficeEditor || usesVvvebEditor || usesSlidesEditor)) setExpanded(true);
              }}
              aria-pressed={editingDocument}
            >
              {editingDocument ? "Preview" : "Edit"}
            </button>
          ) : null}
          {localPath && explorerAvailable ? (
            <button
              type="button"
              className={actionButton}
              onClick={() => void openInFileExplorer(localPath)}
              title={localPath.path}
            >
              Show in folder
            </button>
          ) : null}
          {artifact.downloadAvailable ? (
            <a
              href={downloadUrl}
              className="neu-button-icon inline-flex shrink-0 items-center justify-center rounded-lg px-2 py-1.5 text-[var(--ink-muted)] hover:bg-[var(--paper-strong)]"
              aria-label={`Download ${artifact.filename}`}
              title="Download"
            >
              <svg
                viewBox="0 0 16 16"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M8 2v7.5M5.25 7 8 9.75 10.75 7" />
                <path d="M3 11.5v1.25c0 .7.55 1.25 1.25 1.25h7.5c.7 0 1.25-.55 1.25-1.25V11.5" />
              </svg>
            </a>
          ) : null}
          {expanded ? null : (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              aria-label="Expand artifact"
              title="Expand"
              className="neu-button-icon shrink-0 rounded-lg px-2 py-1.5 text-sm text-[var(--ink-muted)] hover:bg-[var(--paper-strong)]"
            >
              <svg
                viewBox="0 0 16 16"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M10 2h4v4M14 2l-4.5 4.5" />
                <path d="M6 14H2v-4M2 14l4.5-4.5" />
              </svg>
            </button>
          )}
          {/* In the popup the X closes the popup, as it does over an image;
              the artifact stays open in its dock underneath. */}
          <button
            type="button"
            onClick={expanded ? () => setExpanded(false) : onClose}
            aria-label={expanded ? "Close enlarged view" : "Close artifact"}
            title={expanded ? "Close (Esc)" : undefined}
            className="neu-button-icon shrink-0 rounded-lg px-2 py-1.5 text-sm text-[var(--ink-muted)] hover:bg-[var(--paper-strong)]"
          >
            ✕
          </button>
        </header>
        {activeGardenSave?.status === "error" ? (
          <p role="alert" className="border-b border-[var(--line)] bg-[#fff1ed] px-5 py-2 text-xs text-[#9a4438]">
            {activeGardenSave.message}
          </p>
        ) : null}
        <div
          className={`bb-neu-recessed min-h-0 flex-1 ${
            usesDocumentViewer ||
            usesGenOfficeFallbackPreview ||
            (usesPptxRenderedPreview && !editingDocument) ||
            (editingDocument && (usesVvvebEditor || usesGenOfficeEditor || usesSlidesEditor))
              ? "overflow-hidden p-0"
              : artifact.kind === "document" && !editingDocument
                ? "overflow-auto p-0"
                : "overflow-auto px-5 py-4"
          }`}
        >
          {renderBody()}
        </div>
      </aside>
  );

  const markdownEditorModal = markdownEditorOpen && typeof document !== "undefined"
    ? createPortal(
        <div className="bb-modal-backdrop bb-viewer-overlay fixed z-[90] p-2 sm:p-5">
          <section
            role="dialog"
            aria-modal="true"
            aria-label={`Edit ${artifact.title}`}
            className="h-full min-h-0 overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-bg)] shadow-2xl"
          >
            <MarkdownArtifactEditor
              initialArtifact={artifact}
              onClose={() => setMarkdownEditorOpen(false)}
            />
          </section>
        </div>,
        document.body,
      )
    : null;

  // Expanded, the panel has to leave whatever lane it was living in: a surface
  // that hosts the dock in its own flex row cannot give it the whole window, so
  // it moves to the body for as long as it is expanded.
  if (expanded && typeof document !== "undefined") {
    return (
      <>
        {createPortal(
          <div
            className="bb-artifact-popup-backdrop bb-viewer-overlay fixed z-[80] flex items-center justify-center bg-black/75 p-3 backdrop-blur-sm sm:p-6"
            aria-modal="true"
            onMouseDown={(event) => {
              // A press on the dimmed backdrop closes the popup, the way it
              // closes an image preview; one inside the panel never does.
              if (event.target === event.currentTarget) setExpanded(false);
            }}
          >
            {panel}
          </div>,
          document.body,
        )}
        {markdownEditorModal}
      </>
    );
  }

  if (dockHost) {
    return (
      <>
        {createPortal(panel, dockHost)}
        {markdownEditorModal}
      </>
    );
  }

  return (
    <>
      {/* A free-floating dock covers the app under the desktop breakpoint —
          there is no width to share there — so it keeps a scrim to dismiss it
          by. Wider than that the app makes room beside it instead, and a scrim
          over a chat the user can still type into would be a lie. */}
      <div
        className="bb-modal-backdrop fixed inset-0 z-[69] lg:hidden"
        aria-hidden="true"
        onClick={onClose}
      />
      {panel}
      {markdownEditorModal}
    </>
  );
}
