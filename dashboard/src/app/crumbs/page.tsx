import type { Metadata } from "next";
import { getServerSession } from "next-auth/next";
import { redirect } from "next/navigation";

import BackLink from "@/app/components/back-link";
import NavbarPath from "@/app/components/navbar-path";
import NavbarFlowerWind from "@/app/components/navbar-flower-wind";
import { authOptions } from "@/lib/auth-options";
import { getNavbarFlowers } from "@/lib/profile/navbar-shortcuts-store.ts";
import CrumbsClient from "./crumbs-client";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Crumbs", description: "Notes people leave on the web, anchored to the passage they are about." };

/** Crumbs opens in its own tab, so like Plan and Organization it renders its own shell. */
export default async function CrumbsPage({ searchParams }: { searchParams: Promise<{ tab?: string | string[]; org?: string | string[] }> }) {
  const session = await getServerSession(authOptions);
  if (!session?.user) redirect("/auth/login?callbackUrl=/crumbs");
  const userId = Number((session.user as { id?: string }).id);
  const { tab, org } = await searchParams;
  // The Crumbs account is part of Breadboard's settings now; old links still land on it.
  if (tab === "account") redirect("/settings#crumbs");
  return (
    <div className="h-screen flex flex-col overflow-hidden">
      <header className="breadboard-flower-navbar relative flex shrink-0 items-center border-b border-gray-800 px-3 py-3.5 sm:px-6">
        <NavbarFlowerWind showFlowers={getNavbarFlowers(userId)} />
        <NavbarPath backFallback={<BackLink iconOnly fixed fallbackHref="/terminal" fallbackLabel="Back to Terminal" />} />
      </header>
      <CrumbsClient initialTab={tab === "organizations" || typeof org === "string" ? "organizations" : undefined} initialOrg={typeof org === "string" ? org : undefined} />
    </div>
  );
}
