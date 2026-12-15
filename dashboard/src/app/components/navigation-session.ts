"use client";

import { getSession } from "next-auth/react";

type Reader = "recall" | "relay";
type Read = { pathname: string; reader: Reader; request: ReturnType<typeof getSession> };
let pending: Read | undefined;

// The two layout effects run together on navigation. Pair just these two
// reads in the current document and synchronous turn. Forget the request
// before it resolves, even when the desktop relay is unavailable. A later
// navigation (including A -> B -> A) must check the current cookies again.
export function getNavigationSession(pathname: string, reader: Reader) {
  const prior = pending;
  pending = undefined;
  const share = typeof window !== "undefined" &&
    process.env.NEXT_PUBLIC_BREADBOARD_SHARE_NAVIGATION_SESSION !== "0";
  if (share && prior && prior.pathname === pathname && prior.reader !== reader) {
    return prior.request;
  }
  const request = getSession({ broadcast: false });
  if (share) {
    const read = { pathname, reader, request };
    pending = read;
    queueMicrotask(() => {
      if (pending === read) pending = undefined;
    });
  }
  return request;
}
