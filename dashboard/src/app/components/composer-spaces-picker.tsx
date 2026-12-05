'use client';

import { useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, LayoutGrid, Search, X } from 'lucide-react';
import { gardenFileApi, gardenFileSize } from '@/lib/garden-files/types';
import { spacesKindForPath, type OfficeFile } from '@/lib/office/types';

/** Pages live as Garden notes, not as a file the chat can read, so they are not offered here. */
const attachable = (file: OfficeFile) => !file.name.toLowerCase().endsWith('.affine');

/** Pick Spaces files to attach to the chat; they go through the same attach path as files from disk. */
export default function ComposerSpacesPicker({ onClose, onAttach }: {
  onClose: () => void;
  onAttach: (files: File[]) => void | Promise<void>;
}) {
  const [query, setQuery] = useState('');
  const [files, setFiles] = useState<OfficeFile[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [attaching, setAttaching] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void fetch('/api/office/files', { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json().catch(() => ({}));
        if (!response.ok || !Array.isArray(body.files)) throw new Error('Could not load your Spaces files.');
        if (!controller.signal.aborted) setFiles((body.files as OfficeFile[]).filter(attachable));
      })
      .catch(() => { if (!controller.signal.aborted) setError('Could not load your Spaces files.'); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [attempt]);

  const visible = useMemo(() => {
    const search = query.trim().toLocaleLowerCase();
    return search ? files.filter((file) => `${file.name} ${file.gardenName}`.toLocaleLowerCase().includes(search)) : files;
  }, [files, query]);

  const toggle = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  async function attach() {
    const chosen = files.filter((file) => selected.has(file.id));
    if (!chosen.length || attaching) return;
    setAttaching(true);
    setError('');
    try {
      const downloads = await Promise.all(chosen.map(async (file) => {
        const response = await fetch(`${gardenFileApi(file.gardenId, file.id)}/content`, { cache: 'no-store' });
        if (!response.ok) throw new Error(`${file.name} could not be read.`);
        const blob = await response.blob();
        return new File([blob], file.name, { type: blob.type || 'application/octet-stream', lastModified: Date.parse(file.updatedAt) || Date.now() });
      }));
      await onAttach(downloads);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The files could not be attached.');
    } finally {
      setAttaching(false);
    }
  }

  return <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-[170] bg-black/45 backdrop-blur-sm" />
      <Dialog.Content className="fixed left-1/2 top-1/2 z-[171] flex max-h-[min(42rem,calc(100dvh-32px))] w-[min(36rem,calc(100vw-24px))] -translate-x-1/2 -translate-y-1/2 flex-col rounded-3xl border border-[var(--line)] bg-[var(--paper-raised)] p-5 text-[var(--ink)] shadow-2xl">
        <div className="flex items-center justify-between gap-4">
          <Dialog.Title className="flex items-center gap-2 text-lg font-medium"><LayoutGrid size={20} />Attach from Spaces</Dialog.Title>
          <Dialog.Close aria-label="Close Spaces picker" className="rounded-full p-2 hover:bg-[var(--paper-strong)]"><X size={18} /></Dialog.Close>
        </div>
        <Dialog.Description className="mb-4 mt-1 text-sm text-[var(--ink-muted)]">Choose documents, sheets, slides or designs to add to this chat.</Dialog.Description>
        <label className="mb-3 flex items-center gap-2 rounded-xl border border-[var(--line)] px-3 py-2.5">
          <Search size={18} className="shrink-0 text-[var(--ink-muted)]" />
          <input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search Spaces files"
            placeholder="Search Spaces files" className="min-w-0 flex-1 bg-transparent text-sm outline-none" />
        </label>
        <div className="min-h-32 overflow-y-auto" aria-busy={loading}>
          {loading ? <p className="p-4 text-sm text-[var(--ink-muted)]" role="status">Loading Spaces files.</p>
            : error && !files.length ? <div className="p-4 text-sm" role="alert">{error} <button className="underline" onClick={() => setAttempt((value) => value + 1)}>Retry</button></div>
            : visible.length === 0 ? <p className="p-4 text-sm text-[var(--ink-muted)]">{query ? 'No Spaces files match your search.' : 'No Spaces files yet. Files you make or edit in Spaces show up here.'}</p>
            : visible.map((file) => {
              const kind = spacesKindForPath(file.path);
              const isSelected = selected.has(file.id);
              return <button key={file.id} type="button" onClick={() => toggle(file.id)} aria-pressed={isSelected}
                className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm outline-none hover:bg-[var(--paper-strong)] focus-visible:bg-[var(--paper-strong)]">
                <span aria-hidden className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-[10px] font-semibold text-white" style={{ backgroundColor: kind?.color ?? '#6b7280' }}>{kind?.badge ?? '•'}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{file.name}</span>
                  <span className="block truncate text-xs text-[var(--ink-muted)]">{file.gardenName} · {gardenFileSize(file.size)}</span>
                </span>
                {isSelected && <Check size={16} aria-label="Selected" />}
              </button>;
            })}
        </div>
        {error && files.length > 0 && <p role="alert" className="mt-3 text-sm text-[var(--danger)]">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <Dialog.Close className="rounded-xl px-4 py-2 text-sm hover:bg-[var(--paper-strong)]">Cancel</Dialog.Close>
          <button type="button" onClick={() => void attach()} disabled={!selected.size || attaching}
            className="rounded-xl bg-[var(--ink)] px-4 py-2 text-sm text-[var(--paper-raised)] disabled:opacity-40">
            {attaching ? 'Attaching.' : selected.size > 1 ? `Attach ${selected.size} files` : 'Attach'}
          </button>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
