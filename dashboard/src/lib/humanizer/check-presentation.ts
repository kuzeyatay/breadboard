// What the agent reads back from humanize_check, on every surface (the Hermes
// tool route and the Word assistant's own tool loop) so the /humanize loop
// behaves the same wherever it runs.

import type { HumanizerCheckReport } from "./service.ts";

const percent = (value: number | null) => (value === null ? null : Math.round(value * 100));

/**
 * What the agent reads. Scores as 0-100 "AI likelihood"; each paragraph keeps
 * its opening words so the agent can find it; `next` says what to do.
 */
export function presentHumanizerCheck(report: HumanizerCheckReport) {
  const paragraphs = report.paragraphs.map((paragraph) => ({
    index: paragraph.index,
    opening: paragraph.opening,
    aiLikelihood: {
      original: percent(paragraph.aiLikelihood.original),
      rewrite: percent(paragraph.aiLikelihood.rewrite),
    },
    flags: paragraph.flags,
  }));
  const target = Math.round(report.target * 100);
  // Without the detector there are no scores, so nothing is ever "above
  // target" and `done` only means the fact and style flags are clear. Say so
  // first, or the loop reads a blind check as a pass (seen 2026-12-03: the
  // detector install was refused for disk space and four checks "passed").
  const blind = report.detectorAvailable
    ? ""
    : `NO AI-LIKELIHOOD SCORES: ${report.detector.unavailable?.detail ?? "the AI-text detector is not available"}. Only facts and style were checked. Do not call this pass checked or done; tell the person in one sentence that the detector did not run and why. `;
  const verdict = report.done
    ? report.review.length > 0
      ? `Done, once you have read the meaning flags on paragraphs ${report.review.join(", ")} and confirmed each claim still says what the original said.`
      : blind
        ? "Facts and style are clear. Deliver the rewrite with that one-sentence note."
        : "Done. Deliver the rewrite."
    : [
        report.documentFlags.some((flag) => flag.code === "paragraphs_changed")
          ? "Keep one rewritten paragraph per original paragraph."
          : "",
        report.revise.length > 0
          ? `Revise paragraphs ${report.revise.join(", ")}: fix every fact and style flag, and rewrite more deeply wherever AI likelihood is above ${target}.`
          : "",
        report.review.length > 0
          ? `Read the meaning flags on paragraphs ${report.review.join(", ")}.`
          : "",
      ]
        .filter(Boolean)
        .join(" ");
  const next = blind + verdict;
  return {
    done: report.done && report.detectorAvailable,
    // The shared conventions (lib/hermes/tool-notices.ts): a detector that is
    // still downloading is `pending`, so the caller waits and checks again
    // instead of ending the turn; one that cannot run must be told.
    ...(report.detectorAvailable
      ? {}
      : report.detector.unavailable?.error === "detector_installing"
        ? {
            pending: {
              detail: report.detector.unavailable.detail,
              retryAfterSeconds: report.detector.unavailable.retryAfterSeconds ?? 15,
            },
          }
        : {
          tell_the_user: `The AI-text detector did not run (${report.detector.unavailable?.detail ?? "not available"}), so this pass has no AI-likelihood scores; only facts and style were checked.`,
        }),
    factsAndStyleClear: report.done,
    next,
    target,
    overall: { original: percent(report.overall.original), rewrite: percent(report.overall.rewrite) },
    revise: report.revise,
    review: report.review,
    documentFlags: report.documentFlags,
    paragraphs,
    detector: report.detectorAvailable
      ? { model: report.detector.model, device: report.detector.device }
      : {
          unavailable: report.detector.unavailable?.detail ??
            "The AI-text detector is not available; the fact and meaning flags still apply.",
        },
    note: "AI likelihood is one local detector's opinion (0-100), not evidence of authorship. Facts outrank the score: never trade a fact for a lower number.",
  };
}
