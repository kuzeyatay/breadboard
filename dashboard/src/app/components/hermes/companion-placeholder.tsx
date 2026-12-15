import { Images, SlidersHorizontal } from "lucide-react";

const labels = {
  view: "Loading interactive view",
  gadget: "Loading gadget",
  photos: "Loading images",
  visualizer: "Loading interactive visualization",
};

/** Used during generation, module loading, deferred mounting and frame startup. */
export default function CompanionPlaceholder({ kind, fill = false }: { kind: keyof typeof labels; fill?: boolean }) {
  const Icon = kind === "photos" ? Images : SlidersHorizontal;
  return (
    <div
      data-companion-placeholder={kind}
      data-selection-exclude=""
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label={kind === "view" ? labels.view : undefined}
      className={`flex w-full min-w-0 flex-col justify-center gap-4 overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-surface)] p-4 ${fill ? "h-full" : "my-3 min-h-36"}`}
    >
      {kind !== "view" && (
        <span className="flex items-center gap-2 text-sm font-medium text-[var(--ink-muted)]">
          <Icon size={16} aria-hidden="true" className="shrink-0 text-[var(--botanical)]" />
          {labels[kind]}…
        </span>
      )}
      <div aria-hidden="true" className="flex h-14 items-stretch gap-3 motion-safe:animate-pulse">
        <span className="w-1/3 rounded-lg bg-[var(--line)]" />
        {kind === "photos" ? <>
          <span className="w-1/3 rounded-lg bg-[var(--line)]" />
          <span className="w-1/3 rounded-lg bg-[var(--line)]" />
        </> : (
          <span className="flex flex-1 flex-col justify-evenly gap-2">
            {[35, 72].map((position) => (
              <span key={position} className="relative h-1 rounded-full bg-[var(--line)]">
                <span className="absolute top-1/2 size-3 -translate-y-1/2 rounded-full bg-[var(--ink-muted)] opacity-50" style={{ left: `${position}%` }} />
              </span>
            ))}
          </span>
        )}
      </div>
    </div>
  );
}
