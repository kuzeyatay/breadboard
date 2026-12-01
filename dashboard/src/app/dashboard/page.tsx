import type { Metadata } from "next";
import DashboardPageShell from "./dashboard-page-shell";

// This address now opens the Terminal, so the tab is named for it.
export const metadata: Metadata = { title: "Terminal — breadboard" };

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ terminalChat?: string | string[] }>;
}) {
  const requested = await searchParams;
  const initialTerminalChatId = Array.isArray(requested.terminalChat)
    ? requested.terminalChat[0] ?? null
    : requested.terminalChat ?? null;
  return (
    <DashboardPageShell
      initialTerminalPanel={null}
      initialTerminalChatId={initialTerminalChatId}
    />
  );
}
