import type { HumanizerReviewPresentation, HumanizerScoreSummary } from "@/lib/humanizer/review-types";
import type { AutoHumanizeProgress } from "./auto-humanize";

export interface NaturalRewriteResult {
  humanizerReview?: HumanizerReviewPresentation;
  contentVersions?: { review?: HumanizerScoreSummary };
}

/** Use the persisted version score after a transcript reload, too. */
export function messageRewriteReview(message: NaturalRewriteResult): HumanizerReviewPresentation | undefined {
  const score = message.contentVersions?.review;
  return message.humanizerReview ?? (score ? { ...score, adopted: true, disposition: "adopted" } : undefined);
}

export default function RewriteStatus({ review, progress }: {
  review?: HumanizerReviewPresentation;
  progress?: AutoHumanizeProgress;
}) {
  if (!review || (progress && progress.state !== "complete")) {
    return progress ? <span role="status" className="ml-2 text-xs text-[var(--ink-muted)]">{progress.message}</span> : null;
  }
  const kept = !review.adopted;
  const reason = review.disposition === "kept_integrity"
    ? "The rewrite did not preserve the answer."
    : review.disposition === "kept_worse"
      ? "The rewrite scored worse."
      : kept ? "The rewrite did not improve the score." : "Rewritten naturally.";
  // Detector scores are a local classifier's AI likelihood (0-100); older
  // versions and the fallback carry the legacy pattern count, labelled as such.
  const detector = review.scorer === "detector";
  const title = detector
    ? `${reason} AI likelihood from Breadboard's local AI-text detector; lower reads more human. One detector's opinion, not evidence of authorship.`
    : `${reason} Lower is better. This measures writing patterns, not the probability that text is AI-written.`;
  return (
    <span role="status" className="ml-2 text-xs tabular-nums text-[var(--ink-muted)]" title={title}>
      {detector ? "AI likelihood" : "Style score"} {review.original}{detector ? "%" : ""} → {review.rewrite}
      {detector ? "%" : ""}{kept ? " · original kept" : ""}
    </span>
  );
}
