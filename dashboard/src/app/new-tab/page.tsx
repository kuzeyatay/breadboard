import { redirectToTerminal } from "@/lib/terminal-redirect";

export default function LegacyTerminalPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return redirectToTerminal(searchParams);
}
