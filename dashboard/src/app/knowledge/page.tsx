import type { Metadata } from "next";
import { getServerSession } from "next-auth/next";
import { redirect } from "next/navigation";

import BackLink from "@/app/components/back-link";
import NavBar from "@/app/components/navbar";
import TerminalBrowserControls from "@/app/new-tab/terminal-browser-controls";
import { authOptions } from "@/lib/auth-options";
import { getNavbarFlowers } from "@/lib/profile/navbar-shortcuts-store.ts";
import BrainMapPanel from "../profile/brain-map-panel";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  icons: { icon: "/knowledge-map.svg" },
  title: "Knowledge — breadboard",
  description: "How the ideas in your Gardens are organized and connected.",
};

/** The Knowledge map, on its own page (it used to be a tab of Settings). */
export default async function KnowledgePage({
  searchParams,
}: {
  searchParams: Promise<{ scope?: string | string[]; organization?: string | string[] }>;
}) {
  const session = await getServerSession(authOptions);
  if (!session?.user) redirect("/auth/login?callbackUrl=/knowledge");
  const userId = Number((session.user as { id?: string }).id);
  if (!Number.isFinite(userId) || userId <= 0) redirect("/auth/login?callbackUrl=/knowledge");
  const email = session.user.email ?? "";
  const ownerKey = (email || String(userId)).trim().toLowerCase();

  const requested = await searchParams;
  const first = (value?: string | string[]) => (Array.isArray(value) ? value[0] : value);
  const organization = first(requested.organization);
  const initialScope =
    first(requested.scope) === "organization" && organization ? organization.slice(0, 320) : "all";

  return (
    <div data-hide-scrollbars className="flex min-h-screen flex-col bg-[var(--paper-bg)] text-white">
      <NavBar
        email={email}
        showFlowers={getNavbarFlowers(userId)}
        showActions={false}
        heading
        backFallback={<BackLink iconOnly fallbackHref="/terminal" fallbackLabel="Back to home" />}
        trailingActions={<TerminalBrowserControls ownerKey={ownerKey} />}
      />
      <main className="mx-auto w-full max-w-[1600px] flex-1 px-3 py-4 sm:px-5 sm:py-6">
        <BrainMapPanel initialScope={initialScope} userId={userId} />
      </main>
    </div>
  );
}
