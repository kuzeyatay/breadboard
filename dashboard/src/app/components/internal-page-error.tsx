"use client";

import { useTransition } from "react";
import { usePathname } from "next/navigation";
import ReloadableFetchError from "@/app/components/reloadable-fetch-error";
import { usePageLoading } from "@/app/components/use-page-loading";

export default function InternalPageError({ unstable_retry }: { unstable_retry: () => void }) {
  const path = usePathname();
  const name = path.includes("/pdf/") ? "The PDF" : path.startsWith("/gardens/") ? "The Garden" : "Settings";
  const [pending, start] = useTransition();
  usePageLoading(pending);
  return (
    <main className="mx-auto w-full max-w-5xl px-6 py-8">
      <ReloadableFetchError
        className="justify-start text-sm"
        message={`${name} could not be loaded.`}
        label="Retry loading this page"
        disabled={pending}
        onReload={() => start(unstable_retry)}
      />
    </main>
  );
}
