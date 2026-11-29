import type { OpenUiAnswerResource } from "../lib/generative-ui/contracts";

/** The static widgets embed does not ship the OpenUI runtime; Breadboard does. */
export default function OpenUiAnswerStub({ resource }: { resource: OpenUiAnswerResource }) {
  return (
    <p className="mb-4 rounded-2xl border border-[var(--line)] bg-[var(--paper-raised)] p-4 text-sm text-[var(--ink-muted)]">
      <strong className="block text-[var(--ink-heading)]">{resource.title}</strong>
      This interactive answer opens in Breadboard.
    </p>
  );
}
