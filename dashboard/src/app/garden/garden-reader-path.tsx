"use client";

import type { ReactNode } from "react";
import NavbarPath, { useNavbarLocation } from "@/app/components/navbar-path";
import { GARDENS, tabPath } from "@/lib/navbar-path";

/** Quartz reports page changes through the outer reader URL, including in-frame navigation. */
export default function GardenReaderPath({ slug, name, backFallback }: { slug: string; name: string; backFallback: ReactNode }) {
  const { pathname: root, search } = useNavbarLocation();
  const note = new URLSearchParams(search).get("note");
  const garden = root === `/garden/${encodeURIComponent(slug)}` ? name : tabPath(root)[0]?.label || name;
  const items = [GARDENS, { label: garden, href: root }];
  if (note && note !== "index") {
    items.push({ label: note.split("/").filter(Boolean).at(-1) || note, href: root + "?" + new URLSearchParams({ note }) });
  }
  return <NavbarPath heading items={items} backFallback={backFallback} />;
}
