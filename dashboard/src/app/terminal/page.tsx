import type { Metadata } from "next";
import DashboardPageShell from "@/app/dashboard/dashboard-page-shell";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Terminal — breadboard" };

/** The Terminal: gardens, chats, browser and the bottom dock. */
export default async function TerminalPage({ searchParams }: {
  searchParams: Promise<{ terminalChat?: string | string[] }>;
}) {
  const requested = await searchParams;
  const initialTerminalChatId = Array.isArray(requested.terminalChat)
    ? requested.terminalChat[0] ?? null : requested.terminalChat ?? null;
  return <DashboardPageShell combinedHome initialTerminalChatId={initialTerminalChatId} />;
}
