/** Public account metadata, available before the local services answer. */
export const CLAUDE_PROVIDER = {
  id: "claude",
  label: "Claude",
  vendorLabel: "Anthropic",
  description: "Your Claude Pro or Max subscription.",
  flow: "redirect",
  singleAccount: false,
} as const;
