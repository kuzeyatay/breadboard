/**
 * The place a companion will appear, held from the moment it is known to be
 * coming: an interactive view, a photo strip, a gadget, or the agent's own
 * interactive visualizer. It shows no words: the thinking row above already
 * says what is being built, and a sentence in a box read as content. The label
 * is for screen readers only.
 */
export default function CompanionPlaceholder({ kind }: { kind: "view" | "gadget" | "photos" | "visualizer" }) {
  const label = kind === "gadget" ? "Building a gadget" : kind === "photos" ? "Finding photos" : kind === "visualizer" ? "Building an interactive visualizer" : "Building an interactive view";
  return (
    <div
      data-companion-placeholder={kind}
      role="status"
      aria-live="polite"
      aria-label={label}
      className="my-3 flex h-28 w-full flex-col justify-center gap-2.5 rounded-2xl border border-[var(--line)] bg-[var(--paper-strong)] px-4"
    >
      <span aria-hidden className="h-2 w-2/3 rounded-full bg-[var(--line)] motion-safe:animate-pulse" />
      <span aria-hidden className="h-2 w-1/2 rounded-full bg-[var(--line)] motion-safe:animate-pulse" />
      <span aria-hidden className="h-2 w-1/3 rounded-full bg-[var(--line)] motion-safe:animate-pulse" />
    </div>
  );
}
