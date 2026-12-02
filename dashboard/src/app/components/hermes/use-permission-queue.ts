"use client";

import { useCallback, useState } from "react";
import type { PermissionPrompt } from "./use-agent-session";

/** Multiple parallel tool calls can wait on independent decisions in one chat. */
export function usePermissionQueue() {
  const [requests, setRequests] = useState<PermissionPrompt[]>([]);
  const setPendingPermission = useCallback((prompt: PermissionPrompt | null) => {
    setRequests(current => {
      if (!prompt) return current.length ? [] : current;
      if (current.some(item => item.requestId === prompt.requestId)) return current;
      return [...current, prompt];
    });
  }, []);
  const dismissPermission = useCallback((id: string) => {
    setRequests(current => current.filter(prompt => prompt.requestId !== id));
  }, []);
  return { pendingPermission: requests[0] ?? null, setPendingPermission, dismissPermission };
}
