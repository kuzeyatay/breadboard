"use client";

import { useCallback, useEffect, useState } from "react";
import type { ExternalAgentEdits } from "@/lib/conversations/external-agent-runs.ts";
import { isReviewableCodePath, type ReviewFile } from "@/lib/agent-edits/code-files.ts";

/**
 * What a coding agent changed, and the way back. The file list and diffs are
 * always fetched fresh from the run's two snapshots, so this stays truthful for
 * as long as the message exists.
 */

interface EditsSummary {
  files: ReviewFile[];
  filesChanged: number;
  additions: number;
  deletions: number;
}

const COLLAPSED_FILE_COUNT = 3;

function countLabel(value: number): string {
  return value.toLocaleString("en-US");
}

function splitPath(filePath: string): { directory: string; name: string } {
  const index = filePath.lastIndexOf("/");
  return index === -1
    ? { directory: "", name: filePath }
    : { directory: filePath.slice(0, index + 1), name: filePath.slice(index + 1) };
}

function PatchView({ patch }: { patch: string }) {
  return (
    <pre className="bb-agent-run-inset bb-agent-run-readout mt-[5px] max-h-80 overflow-auto p-[13px]">
      {patch.split("\n").map((line, index) => (
        <div
          key={index}
          className={
            line.startsWith("+") && !line.startsWith("+++")
              ? "text-[var(--botanical)]"
              : line.startsWith("-") && !line.startsWith("---")
                ? "text-[var(--danger)]"
                : "text-[var(--ink-muted)]"
          }
        >
          {line || " "}
        </div>
      ))}
    </pre>
  );
}

interface SnapshotProps {
  gardenSlug: string;
  edits: ExternalAgentEdits;
  agentName: string;
}

export default function AgentEditsCard(props: SnapshotProps) {
  return <SnapshotReview key={JSON.stringify([props.gardenSlug, props.edits.before, props.edits.after])} {...props} />;
}

function SnapshotReview({ gardenSlug, edits, agentName }: SnapshotProps) {
  const [summary, setSummary] = useState<EditsSummary | null>(null);
  const query = `gardenSlug=${encodeURIComponent(gardenSlug)}&before=${edits.before}&after=${edits.after}`;

  const loadSummary = useCallback(async () => {
    const response = await fetch(`/api/agent-edits?${query}`);
    const data = (await response.json().catch(() => ({}))) as Partial<EditsSummary> & {
      error?: string;
    };
    if (!response.ok || !Array.isArray(data.files)) {
      throw new Error(data.error ?? "The changed files could not be read.");
    }
    return data as EditsSummary;
  }, [query]);

  useEffect(() => {
    let active = true;
    loadSummary()
      .then((next) => {
        if (active) setSummary(next);
      })
      .catch(() => {
        if (active) setSummary(null);
      });
    return () => {
      active = false;
    };
  }, [loadSummary]);

  async function readPatch(file: ReviewFile) {
    const filePath = file.path;
    const response = await fetch(`/api/agent-edits?${query}&path=${encodeURIComponent(filePath)}`);
    const data = (await response.json().catch(() => ({}))) as {
      patch?: string;
      error?: string;
    };
    if (!response.ok || typeof data.patch !== "string") {
      throw new Error(data.error ?? "That diff could not be read.");
    }
    return data.patch;
  }

  async function undo() {
    const response = await fetch("/api/agent-edits", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "undo", gardenSlug, ...edits }),
    });
    const data = (await response.json().catch(() => ({}))) as {
      restored?: string[];
      skipped?: string[];
      error?: string;
    };
    if (!response.ok || !Array.isArray(data.restored)) {
      throw new Error(data.error ?? "These changes could not be reverted.");
    }
    return { restored: data.restored.length, skipped: data.skipped ?? [] };
  }

  return summary?.files.some(file => isReviewableCodePath(file.path)) ? (
    <EditReviewCard key={query} files={summary.files} readPatch={readPatch} undoChanges={undo} agentName={agentName} />
  ) : null;
}

export function EditReviewCard<T extends ReviewFile & { id?: number }>({
  files, readPatch, undoChanges, agentName, replyCode = false,
}: {
  files: T[];
  readPatch: (file: T) => string | Promise<string>;
  undoChanges?: () => Promise<{ restored: number; skipped: string[] }>;
  agentName?: string;
  replyCode?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [patches, setPatches] = useState<Record<string, string>>({});
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [undone, setUndone] = useState<{ restored: number; skipped: string[] } | null>(null);
  const [error, setError] = useState("");
  async function openPatch(file: T, key: string) {
    setOpenFile(current => current === key ? null : key);
    if (Object.hasOwn(patches, key)) return;
    setError("");
    try {
      const patch = await readPatch(file);
      setPatches(current => ({ ...current, [key]: patch }));
    } catch (cause) {
      setOpenFile(null);
      setError(cause instanceof Error ? cause.message : "That diff could not be read.");
    }
  }
  async function undo() {
    if (!undoChanges || undoing) return;
    setUndoing(true);
    setError("");
    try { setUndone(await undoChanges()); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "These changes could not be reverted."); }
    finally { setUndoing(false); }
  }
  if (!files.length) return null;
  const knownCounts = files.every(file => file.additions >= 0 && file.deletions >= 0);
  const additions = files.reduce((total, file) => total + file.additions, 0);
  const deletions = files.reduce((total, file) => total + file.deletions, 0);
  const fileCount = new Set(files.map(file => file.path)).size;

  const visible = expanded ? files : files.slice(0, COLLAPSED_FILE_COUNT);
  const hidden = files.length - visible.length;

  return (
    <section className="bb-agent-run-card mt-[13px] space-y-[8px] p-[21px] text-[13px]">
      {/* One line: what changed, by how much, and the two things you can do
          about it. The label already says "files", so no icon repeats it. */}
      <header className="flex flex-wrap items-center gap-x-[8px] gap-y-[5px]">
        <p className="bb-agent-run-title min-w-0">
          {replyCode ? "Code in this reply" : `${undone && !undone.skipped.length ? "Reverted" : "Edited"} ${countLabel(fileCount)} ${fileCount === 1 ? "file" : "files"}`}
          {knownCounts && !replyCode ? <span className="ml-[8px] font-normal tabular-nums">
            <span className="text-[var(--botanical)]">+{countLabel(additions)}</span>{" "}
            <span className="text-[var(--danger)]">-{countLabel(deletions)}</span>
          </span> : null}
        </p>
        <div className="ml-auto flex items-center gap-[5px]">
          {undoChanges && !undone ? (
            <button
              type="button"
              onClick={undo}
              disabled={undoing}
              className="bb-agent-run-action"
            >
              {undoing ? "Reverting." : "Undo"}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              setReviewing((current) => !current);
              setExpanded(true);
            }}
            aria-expanded={reviewing}
            className="bb-agent-run-action"
          >
            {reviewing ? "Close" : "Review"}
          </button>
        </div>
      </header>

      <ul className="space-y-1">
        {visible.map((file) => {
          const { directory, name } = splitPath(file.path);
          const key = String(file.id ?? file.path);
          const open = openFile === key;
          return (
            <li key={key}>
              <button
                type="button"
                disabled={file.binary}
                onClick={() => openPatch(file, key)}
                aria-expanded={open}
                className="flex w-full items-center gap-2 rounded-lg px-1 py-1 text-left transition-colors hover:bg-[var(--paper-strong)]"
              >
                <span className="min-w-0 flex-1 truncate">
                  <span className="text-[var(--ink-muted)]">{directory}</span>
                  <span className="font-medium text-[var(--ink-heading)]">{name}</span>
                  {!replyCode && file.status !== "modified" ? (
                    <span className="ml-[8px] text-[11px] text-[var(--ink-muted)]">
                      {file.status}
                    </span>
                  ) : null}
                </span>
                <span className="shrink-0 tabular-nums">
                  {file.binary ? (
                    <span className="text-[var(--ink-muted)]">binary</span>
                  ) : !replyCode && file.additions >= 0 ? (
                    <>
                      <span className="text-[var(--botanical)]">+{countLabel(file.additions)}</span>{" "}
                      <span className="text-[var(--danger)]">-{countLabel(file.deletions)}</span>
                    </>
                  ) : null}
                </span>
              </button>
              {(open || reviewing) && !file.binary ? (
                Object.hasOwn(patches, key) ? (
                  <PatchView patch={patches[key] || "(Empty diff)"} />
                ) : reviewing && !open ? (
                  <button
                    type="button"
                    onClick={() => openPatch(file, key)}
                    className="bb-agent-run-label px-1 underline-offset-2 hover:underline"
                  >
                    {replyCode ? "Show code" : "Show diff"}
                  </button>
                ) : (
                  <p className="bb-agent-run-label px-1">Loading diff.</p>
                )
              ) : null}
            </li>
          );
        })}
      </ul>

      {hidden > 0 ? (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="flex items-center gap-1 px-1 text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-heading)]"
        >
          Show {countLabel(hidden)} more {hidden === 1 ? "file" : "files"}
          <svg aria-hidden className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="m6 9 6 6 6-6" />
          </svg>
        </button>
      ) : null}

      {undone ? (
        <p className="px-1 text-[var(--ink-muted)]">
          Put back {countLabel(undone.restored)}{" "}
          {undone.restored === 1 ? "file" : "files"} to the state before {agentName} ran.
          {undone.skipped.length
            ? ` Left ${countLabel(undone.skipped.length)} ${
                undone.skipped.length === 1 ? "file" : "files"
              } alone — edited since the run: ${undone.skipped.join(", ")}.`
            : ""}
        </p>
      ) : null}
      {error ? <p className="px-1 text-[var(--danger)]">{error}</p> : null}
    </section>
  );
}
