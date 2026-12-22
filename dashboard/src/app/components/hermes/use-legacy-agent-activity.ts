"use client";

import { usePermissionQueue } from "./use-permission-queue";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatTextSelectionReference } from "@/lib/chat-text-selection.ts";
import type { ChatRuntimeControl } from "@/lib/hermes/chat-runtime-control.ts";
import { handleGardenPageEditResult } from "@/lib/garden-document-events";
import { clarificationExpired, readPendingClarification } from "@/lib/hermes/clarification";
import { useClarificationDeadline } from "./use-clarification-deadline";
import { isYoloModeEnabled, useYoloMode, useLiveYoloSwitch } from "@/app/components/use-yolo-mode";
import {
  activityLabelForTool,
  evidenceKindForTool,
} from "@/lib/hermes/evidence";
import type {
  ActivityItem,
  ClarificationPrompt,
  ConnectionState,
  PermissionPrompt,
} from "./use-agent-session";
import {
  ClarificationExpiredError,
  submitClarificationAnswer,
  submitPermissionDecision,
} from "./permission-client";
import {
  attachmentOnlyMessageText,
  attachmentsForRequest,
  type ChatAttachment,
} from "@/lib/chat-attachments.ts";

type LegacyRuntimeEvent = Record<string, unknown> & { type?: string };

export function useLegacyAgentActivity(restored?: {
  sessionReference: string | number | null;
  runtimeControl?: ChatRuntimeControl | null;
}) {
  const [activities, setActivities] = useState<ActivityItem[]>([]);
  const [connection, setConnection] = useState<ConnectionState>("idle");
  const { pendingPermission, setPendingPermission, dismissPermission } = usePermissionQueue();
  const [pendingClarification, setPendingClarificationState] =
    useState<ClarificationPrompt | null>(null);
  const runtimeSessionId = useRef<number | null>(null);
  const runtimeRunId = useRef<string | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const resolvedClarifications = useRef(new Set<string>());
  const clarificationInFlight = useRef<string | null>(null);
  const pendingClarificationRef = useRef<ClarificationPrompt | null>(null);
  const setPendingClarification = useCallback((prompt: ClarificationPrompt | null) => {
    pendingClarificationRef.current = prompt;
    setPendingClarificationState(prompt);
  }, []);
  const expireClarification = useCallback((requestId: string) => {
    resolvedClarifications.current.add(`${runtimeSessionId.current}:${requestId}`);
    if (pendingClarificationRef.current?.requestId === requestId) {
      setPendingClarification(null);
      setConnection("streaming");
    }
    setActivities((current) => current.map((item) =>
      item.id === `clarify-${requestId}` && item.status === "permission_required"
        ? { ...item, status: "cancelled", completedAt: new Date().toISOString() }
        : item,
    ));
  }, [setPendingClarification]);
  useClarificationDeadline(pendingClarification, expireClarification);
  // Garden Chat knows its canonical conversation before the runtime event
  // arrives. Keep that reference so Stop works during document preparation.
  const pendingSessionReference = useRef<string | number | null>(null);
  const requestController = useRef<AbortController | null>(null);
  const [yoloMode] = useYoloMode();
  const yoloSync = useLiveYoloSwitch(runtimeSessionId, runtimeRunId);
  const lastAutomatic = useRef<string | null>(null);

  const restoredReference = restored?.sessionReference;
  // Polling can return a fresh object for the same run. Only reset the
  // activity when the control values actually change.
  const restoredSessionId = restored?.runtimeControl?.sessionId ?? null;
  const restoredRunId = restored?.runtimeControl?.runId ?? null;
  const restoredQuestion = restored?.runtimeControl?.pendingClarification;
  useEffect(() => {
    if (restoredReference === undefined) return;
    // The live stream is newer than a history poll. Once the selected chat
    // changes, invalidate its callbacks without cancelling the background turn.
    if (requestController.current && pendingSessionReference.current === restoredReference) return;
    requestController.current = null;
    pendingSessionReference.current = restoredReference;
    runtimeSessionId.current = restoredSessionId;
    runtimeRunId.current = restoredRunId;
    setActiveRunId(restoredRunId);
    const question = readPendingClarification(restoredQuestion);
    const key = question ? `${restoredSessionId}:${question.requestId}` : null;
    const pending = key && !resolvedClarifications.current.has(key) && clarificationInFlight.current !== key ? question : null;
    setPendingClarification(pending);
    setPendingPermission(null);
    setConnection(pending ? "waiting" : restoredRunId ? "streaming" : "idle");
    setActivities(pending ? [{ id: `clarify-${pending.requestId}`, kind: "permission",
      label: "Waiting for your answer", detail: pending.question,
      status: "permission_required", startedAt: new Date().toISOString() }] : []);
  }, [restoredReference, restoredSessionId, restoredRunId, restoredQuestion, setPendingClarification, setPendingPermission]);

  const start = useCallback((sessionReference?: string | number | null) => {
    const controller = new AbortController();
    requestController.current = controller;
    runtimeSessionId.current = null;
    runtimeRunId.current = null;
    setActiveRunId(null);
    pendingSessionReference.current = sessionReference ?? null;
    setPendingPermission(null);
    setPendingClarification(null);
    setConnection("connecting");
    setActivities([
      {
        id: "reasoning",
        kind: "reasoning",
        label: "Thinking",
        status: "running",
        startedAt: new Date().toISOString(),
      },
    ]);
    return controller.signal;
  }, [setPendingClarification]);

  const bindSession = useCallback((reference: string | number | null, ownerSignal?: AbortSignal) => {
    if (!requestController.current || reference === null) return;
    // A checkpoint for the previous conversation can resolve after a new start.
    if (ownerSignal && (ownerSignal.aborted || requestController.current.signal !== ownerSignal)) return;
    pendingSessionReference.current = reference;
  }, []);

  const handleEvent = useCallback((
    event: LegacyRuntimeEvent,
    ownerSignal?: AbortSignal,
  ) => {
    if (
      ownerSignal &&
      (ownerSignal.aborted || requestController.current?.signal !== ownerSignal)
    ) {
      return;
    }
    if (event.type === "runtime") {
      const id = Number(event.sessionId);
      if (Number.isInteger(id) && id > 0) runtimeSessionId.current = id;
      runtimeRunId.current =
        typeof event.runId === "string" && event.runId.trim()
          ? event.runId.trim()
          : null;
      setActiveRunId(runtimeRunId.current);
      setConnection("streaming");
      return;
    }
    if (event.type === "tool") {
      const toolName =
        typeof event.toolName === "string" ? event.toolName : "tool";
      const id =
        typeof event.toolCallId === "string"
          ? event.toolCallId
          : `${toolName}-${Date.now()}`;
      const status =
        event.status === "failed"
          ? "failed"
          : event.status === "completed"
            ? "completed"
            : "running";
      if (status === "completed") handleGardenPageEditResult(toolName, event.details);
      setActivities((current) => {
        const existing = current.find((item) => item.id === `tool-${id}`);
        const item: ActivityItem = {
          id: `tool-${id}`,
          kind: evidenceKindForTool(toolName),
          label: activityLabelForTool(toolName),
          detail: typeof event.summary === "string" ? event.summary : toolName,
          status,
          startedAt: existing?.startedAt ?? new Date().toISOString(),
          ...(status === "running"
            ? {}
            : { completedAt: new Date().toISOString() }),
          toolCallId: id,
        };
        return existing
          ? current.map((candidate) =>
              candidate.id === item.id ? item : candidate,
            )
          : [...current, item];
      });
      return;
    }
    if (event.type?.startsWith("artifact.")) {
      const artifactId =
        typeof event.artifactId === "string" ? event.artifactId : null;
      if (!artifactId) return;
      const metadata =
        event.metadata && typeof event.metadata === "object"
          ? (event.metadata as Record<string, unknown>)
          : {};
      setActivities((current) => {
        const id = `artifact-${artifactId}`;
        const existing = current.find((item) => item.id === id);
        const title =
          typeof metadata.title === "string" && metadata.title.trim()
            ? metadata.title.trim()
            : existing?.detail || "artifact";
        const failed =
          event.type === "artifact.failed" || event.status === "failed";
        const completed =
          event.type === "artifact.completed" || event.status === "ready";
        const item: ActivityItem = {
          id,
          kind: "artifact",
          label: failed ? `Could not build ${title}` : `Building ${title}.`,
          detail: title,
          status: failed ? "failed" : completed ? "completed" : "running",
          startedAt: existing?.startedAt ?? new Date().toISOString(),
          ...(failed || completed
            ? { completedAt: new Date().toISOString() }
            : {}),
        };
        return existing
          ? current.map((candidate) => (candidate.id === id ? item : candidate))
          : [...current, item];
      });
      return;
    }
    if (event.type === "clarify") {
      const prompt = readPendingClarification(event);
      if (!prompt) return;
      const { requestId, question } = prompt;
      const key = `${runtimeSessionId.current}:${requestId}`;
      if (resolvedClarifications.current.has(key) || clarificationInFlight.current === key) return;
      setPendingClarification(prompt);
      setConnection("waiting");
      setActivities((current) => [
        ...current,
        {
          id: `clarify-${requestId}`,
          kind: "permission",
          label: "Waiting for your answer",
          detail: question,
          status: "permission_required",
          startedAt: new Date().toISOString(),
        },
      ]);
      return;
    }
    if (event.type === "clarify_expired") {
      if (typeof event.requestId === "string") expireClarification(event.requestId);
      return;
    }
    if (
      event.type === "permission" &&
      event.preflight &&
      typeof event.preflight === "object" &&
      !Array.isArray(event.preflight)
    ) {
      // A capability preflight has no running Hermes request to approve. Its
      // owning surface creates the scoped grant and retries the paused turn;
      // posting this id to /api/hermes/permissions only records a decision
      // against a run that was already cancelled.
      return;
    }
    if (event.type === "permission") {
      const requestId =
        typeof event.requestId === "string" ? event.requestId : "";
      if (!requestId) return;
      const prompt: PermissionPrompt = {
        requestId,
        permission:
          typeof event.permission === "string" ? event.permission : "unknown",
        description:
          typeof event.description === "string"
            ? event.description
            : "The agent requested permission.",
        risk:
          event.risk === "overwrite" ||
          event.risk === "delete" ||
          event.risk === "sensitive" ||
          event.risk === "execute" ||
          event.risk === "write" ||
          event.risk === "move" ||
          event.risk === "network" ||
          event.risk === "install"
            ? event.risk
            : "network",
        affectedPaths: Array.isArray(event.affectedPaths)
          ? event.affectedPaths.filter(
              (value): value is string => typeof value === "string",
            )
          : [],
        command: typeof event.command === "string" ? event.command : undefined,
        sourcePath:
          typeof event.sourcePath === "string" ? event.sourcePath : undefined,
        destinationPath:
          typeof event.destinationPath === "string"
            ? event.destinationPath
            : undefined,
        allowSession: event.allowSession === true,
      };
      if (isYoloModeEnabled()) {
        const sessionId = runtimeSessionId.current;
        if (!sessionId) {
          setPendingPermission(prompt);
          setConnection("waiting");
          return;
        }
        setConnection("streaming");
        const runId = runtimeRunId.current;
        lastAutomatic.current = `${runId}:${requestId}`;
        void yoloSync.current.then(() => submitPermissionDecision(requestId, sessionId, "once", true)).catch(() => {
          if (runtimeSessionId.current !== sessionId || runtimeRunId.current !== runId) return;
          setPendingPermission(prompt);
          setConnection("waiting");
        });
        return;
      }
      setPendingPermission(prompt);
      setConnection("waiting");
      setActivities((current) => [
        ...current,
        {
          id: `permission-${requestId}`,
          kind: "permission",
          label: prompt.description,
          detail: prompt.affectedPaths.join(", ") || prompt.command,
          status: "permission_required",
          startedAt: new Date().toISOString(),
        },
      ]);
    }
  }, [expireClarification, setPendingClarification]);

  const finish = useCallback((
    failed = false,
    ownerSignal?: AbortSignal,
  ) => {
    if (
      ownerSignal &&
      requestController.current?.signal !== ownerSignal
    ) {
      return;
    }
    requestController.current = null;
    runtimeRunId.current = null;
    setActiveRunId(null);
    pendingSessionReference.current = null;
    setPendingPermission(null);
    setPendingClarification(null);
    setConnection(failed ? "error" : "idle");
    setActivities((current) =>
      current.map((item) =>
        item.status === "running"
          ? {
              ...item,
              status: failed ? "failed" : "completed",
              completedAt: new Date().toISOString(),
            }
          : item,
      ),
    );
  }, [setPendingClarification]);

  const abort = useCallback(async (sessionReference?: string | number | null) => {
    // An explicit reference belongs to the selected chat. Runtime ids can
    // still belong to a different chat whose stream is open in this tab.
    const id =
      sessionReference ??
      pendingSessionReference.current ??
      runtimeSessionId.current;
    const ownsLocalRequest = sessionReference == null ||
      sessionReference === pendingSessionReference.current ||
      sessionReference === runtimeSessionId.current;
    const abortRequest = id
      ? fetch(`/api/hermes/sessions/${id}/abort`, {
          method: "POST",
        }).then((response) => response.ok).catch(() => false)
      : null;
    if (ownsLocalRequest) {
      requestController.current?.abort();
      requestController.current = null;
      setPendingPermission(null);
      setPendingClarification(null);
      runtimeSessionId.current = null;
      runtimeRunId.current = null;
      setActiveRunId(null);
      pendingSessionReference.current = null;
      setConnection("idle");
      setActivities((current) =>
        current.map((item) =>
          item.status === "running" || item.status === "permission_required"
            ? {
                ...item,
                status: "cancelled",
                completedAt: new Date().toISOString(),
              }
            : item,
        ),
      );
    }
    // Callers that immediately replace the turn need the server-side run to be
    // closed before they dispatch its successor.
    return abortRequest ? await abortRequest : true;
  }, [setPendingClarification]);

  const steer = useCallback(async (
    text: string,
    attachments: readonly ChatAttachment[] = [],
    textSelection?: ChatTextSelectionReference,
    // The Garden draws its own copy of the steer under `steer:<id>`; sending
    // that id makes the server's saved steer the same message, not a second one.
    clientRequestId: string = crypto.randomUUID(),
    progressNoteIndex?: number,
  ): Promise<boolean> => {
    const sessionId = runtimeSessionId.current;
    const runId = runtimeRunId.current;
    const trimmed = text.trim() || attachmentOnlyMessageText(attachments);
    if (!sessionId || !runId || !trimmed) return false;

    const requestBody = JSON.stringify({
      runId,
      text: trimmed,
      attachments: attachmentsForRequest(attachments),
      textSelection,
      clientRequestId,
      assistantContentOffset: 0,
      progressNoteIndex,
    });
    // The server holds the request until the runtime takes the correction or
    // the run ends. Nothing here is an error for the person: a steer that is
    // not applied resolves false and the message is sent as the next turn. A
    // dropped connection is retried under the same request id, which the
    // server applies at most once.
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await fetch(`/api/hermes/sessions/${sessionId}/steer`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: requestBody,
        });
      } catch {
        if (attempt >= 2) return false;
        await new Promise((resolve) => setTimeout(resolve, 400));
        continue;
      }
      const body = (await response.json().catch(() => ({}))) as {
        accepted?: boolean;
        code?: string;
      };
      if (response.ok && body.accepted === true) break;
      // An earlier attempt is still holding the correction for this run.
      if (response.status === 409 && body.code === "steer_pending" &&
          attempt < 600 && runtimeRunId.current === runId) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      return false;
    }
    return true;
  }, []);

  const respondToPermission = useCallback(
    async (decision: "once" | "always" | "reject", automatic = false) => {
      const prompt = pendingPermission;
      const sessionId = runtimeSessionId.current;
      if (!prompt || !sessionId) return;
      try {
        if (automatic) await yoloSync.current;
        await submitPermissionDecision(
          prompt.requestId,
          sessionId,
          decision, automatic,
        );
      } catch {
        setConnection("error");
        setActivities((current) =>
          current.map((item) =>
            item.id === `permission-${prompt.requestId}`
              ? {
                  ...item,
                  detail: "Permission response failed.",
                }
              : item,
          ),
        );
        return;
      }
      dismissPermission(prompt.requestId);
      setConnection("streaming");
      setActivities((current) =>
        current.map((item) =>
          item.id === `permission-${prompt.requestId}`
            ? {
                ...item,
                status: decision === "reject" ? "denied" : "completed",
                completedAt: new Date().toISOString(),
              }
            : item,
        ),
      );
    },
    [pendingPermission, dismissPermission],
  );

  const respondToClarification = useCallback(
    async (answer: string) => {
      const prompt = pendingClarificationRef.current;
      const sessionId = runtimeSessionId.current;
      const runId = runtimeRunId.current;
      const trimmed = answer.trim();
      if (!prompt || !sessionId || !trimmed || clarificationInFlight.current) return false;
      if (clarificationExpired(prompt)) {
        expireClarification(prompt.requestId);
        return false;
      }
      const key = `${sessionId}:${prompt.requestId}`;
      clarificationInFlight.current = key;
      setPendingClarification(null);
      setConnection("streaming");
      try {
        await submitClarificationAnswer(prompt.requestId, sessionId, trimmed);
      } catch (error) {
        if (runtimeSessionId.current !== sessionId || runtimeRunId.current !== runId) return false;
        if (error instanceof ClarificationExpiredError || clarificationExpired(prompt)) {
          expireClarification(prompt.requestId);
        } else if (!pendingClarificationRef.current && !resolvedClarifications.current.has(key)) {
          setPendingClarification(prompt);
          setConnection("waiting");
          setActivities((current) =>
          current.map((item) =>
            item.id === `clarify-${prompt.requestId}`
              ? { ...item, detail: "The answer could not be delivered." }
              : item,
          ),
          );
        }
        return false;
      } finally {
        if (clarificationInFlight.current === key) clarificationInFlight.current = null;
      }
      resolvedClarifications.current.add(key);
      if (runtimeSessionId.current !== sessionId || runtimeRunId.current !== runId) return true;
      setActivities((current) =>
        current.map((item) =>
          item.id === `clarify-${prompt.requestId}`
            ? {
                ...item,
                status: "completed",
                detail: trimmed,
                completedAt: new Date().toISOString(),
              }
            : item,
        ),
      );
      return true;
    },
    [expireClarification, setPendingClarification],
  );

  useEffect(() => {
    if (!yoloMode) lastAutomatic.current = null;
    if (!yoloMode) { lastAutomatic.current = null; return; }
    if (!pendingPermission) return;
    const key = `${runtimeRunId.current}:${pendingPermission.requestId}`;
    if (lastAutomatic.current === key) return;
    const timer = window.setTimeout(() => {
      lastAutomatic.current = key;
      void respondToPermission("once", true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [pendingPermission, respondToPermission, yoloMode]);

  return {
    activities,
    connection,
    activeRunId,
    pendingPermission,
    pendingClarification,
    start,
    bindSession,
    handleEvent,
    finish,
    abort,
    steer,
    respondToPermission,
    respondToClarification,
  };
}
