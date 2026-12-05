"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ASSISTANT_MODELS_CHANGED_EVENT,
  notifyAssistantModelsChanged,
} from "@/app/components/use-assistant-models";
import SettingsOpenaiWeb from "@/app/components/settings-openai-web";
import { useOptionalComponentInstall } from "@/app/components/use-optional-component-install";
import type { CliproxyStatus } from "@/lib/cliproxy/management";
import { CLAUDE_PROVIDER } from "@/lib/cliproxy/claude-provider";
import { readTerminalData } from "@/lib/terminal-data-client";
import {
  fetchCachedSettings,
  invalidateSettingsCache,
} from "@/lib/settings-client-cache";

/**
 * Every account Breadboard is signed in to, and the only place one is added.
 *
 * ChatGPT and the subscription plans used to be two panels with two headings,
 * which read as two different kinds of thing. They are not: each row is an
 * account, named after the vendor whose models it unlocks — the same naming the
 * model picker uses, so "Claude" and "Anthropic" cannot look like two entries.
 *
 * Adding one used to be somewhere else again: this list had a button that
 * opened a second vendor picker. The provider header now owns that action,
 * while Sign out remains beside the specific account it removes.
 *
 * One account per provider is *active* — the one requests go to — and it is
 * the only one with a green dot; the rest are signed in and waiting, amber.
 * Switch sits on those waiting rows and makes that account the active one
 * without any OAuth, so trying the other account is one click and undoable.
 * (Only a vendor that can hold a single account keeps Switch in its header,
 * where it still means "sign in as someone else".)
 *
 * ChatGPT authenticates through ChatMock's own OAuth (this panel drives it, and
 * preserves the current credential first so a sign-in adds rather than
 * replaces); the rest authenticate through the local subscription proxy, which
 * stores one credential file per account.
 */

interface ChatmockAccount {
  signedIn: boolean;
  email: string | null;
  plan: string;
  accountId: string | null;
  lastRefresh: string | null;
  authPath: string | null;
  profile: "configured" | "chatmock" | "codex" | null;
  fallbackProfiles: string[];
}

/** One ChatGPT account as ChatMock reports it, including its quota cooldown. */
interface ChatgptAccountRow {
  key: string;
  email: string | null;
  plan: string | null;
  /** The account in `auth.json`, which the login flow keeps writing to. */
  primary: boolean;
  /**
   * The account the user chose (the primary). A spent plan window does not
   * undo the choice: it stays active, `standIn` names the sibling serving in
   * its place, and it resumes by itself when the window resets.
   */
  active: boolean;
  standIn: string | null;
  /** Whether requests go to this account right now. */
  serving: boolean;
  connectedAt: string | null;
  /**
   * Its quota cooldown, if any. Shown on the row: an amber dot alone reads as
   * "waiting its turn", when the account may in fact be out of usage for days.
   */
  available: boolean;
  cooldownSeconds: number;
  cooldownReason: string | null;
}

interface ChatmockLoginState {
  status: "idle" | "awaiting_authorization" | "completed" | "failed" | "cancelled";
  authorizationUrl: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

interface AccountPayload {
  account?: ChatmockAccount;
  login?: ChatmockLoginState;
  error?: string;
  archivedPath?: string | null;
  detail?: string;
}

const POLL_INTERVAL_MS = 2000;

async function subscriptionStatus(response: Response): Promise<CliproxyStatus> {
  if (!response.ok) throw new Error("Subscription accounts could not be checked.");
  const status: CliproxyStatus = await response.json();
  if (!Array.isArray(status.accounts) || !Array.isArray(status.models) ||
      !status.providers?.some(provider => provider.id === CLAUDE_PROVIDER.id) ||
      typeof status.claudeInstalled !== "boolean") {
    throw new Error("Incomplete subscription account status.");
  }
  return status;
}

/**
 * Connectedness as a dot rather than a word. The row already names the account
 * and the address it belongs to; all the badge added was one bit, in a pill
 * wide enough to crowd the buttons next to it. A dot carries that bit, and —
 * unlike the badge, which could only be present or absent — it can say "not
 * connected" as plainly as it says "connected". The label stays as the
 * accessible name and the tooltip: colour on its own is not a status anyone
 * should have to decode.
 *
 * Green is reserved for the account that is actually serving. A second
 * account signed in beside it is amber: connected, but requests are not
 * going to it. With three ChatGPT rows all green there was no way to tell
 * which one a reply had come from.
 *
 * Deliberately the same bare 8px circle as the runtime lamp in the terminal
 * header, so one shape means "is this thing up" everywhere. Its colours come
 * from the palette rather than the terminal's literal hexes, because this
 * panel is themed and that header is not.
 */
type ConnectionState = "active" | "standby" | "off";

const CONNECTION_DOT: Record<ConnectionState, { label: string; className: string }> = {
  active: { label: "Active", className: "bg-[var(--botanical)]" },
  standby: { label: "Connected, not active", className: "bg-[var(--standby)]" },
  off: { label: "Not connected", className: "bg-[var(--danger)]" },
};

function ConnectionDot({ state }: { state: ConnectionState }) {
  const { label, className } = CONNECTION_DOT[state];
  return (
    <span
      role="status"
      aria-label={label}
      title={label}
      className={`h-2 w-2 shrink-0 rounded-full ${className}`}
    />
  );
}

/** "4d 10h" — the resolution a plan window is worth; seconds are noise. */
function formatRest(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const days = Math.floor(clamped / 86400);
  const hours = Math.floor((clamped % 86400) / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const parts = [days ? `${days}d` : "", hours ? `${hours}h` : "", minutes ? `${minutes}m` : ""];
  return parts.filter(Boolean).join(" ") || "under a minute";
}

/**
 * One line for a resting account. ChatGPT's own message is "The usage limit
 * has been reached", which says nothing about when that ends; the cooldown
 * length does.
 */
const FIVE_HOURS_SECONDS = 5 * 60 * 60;

function describeRest(reason: string | null, seconds: number, standIn: string | null): string {
  let what = reason?.trim() || "Out of usage";
  // A cooldown recorded before ChatMock learned to name the window carries
  // the backend's bare sentence. A reset more than five hours out can only be
  // the weekly window; say so, or the reader checks the five-hour meter and
  // finds it nearly empty.
  if (/usage limit has been reached/i.test(what) && !/weekly|5-hour/i.test(what) && seconds > FIVE_HOURS_SECONDS) {
    what = "The weekly Codex usage limit has been reached";
  }
  const parts = [seconds > 0 ? `${what} · resets in ${formatRest(seconds)}` : what];
  if (standIn) parts.push(`${standIn} stands in until then`);
  return parts.join(" · ");
}

/** Oldest first; unknown dates stay visible at the end in their source order. */
function chronological<T extends { connectedAt: string | null }>(rows: readonly T[]): T[] {
  return rows
    .map((row, index) => ({ row, index }))
    .sort((left, right) => {
      if (left.row.connectedAt === right.row.connectedAt) return left.index - right.index;
      if (left.row.connectedAt === null) return 1;
      if (right.row.connectedAt === null) return -1;
      return left.row.connectedAt.localeCompare(right.row.connectedAt);
    })
    .map(({ row }) => row);
}

export default function SettingsAccounts() {
  const [account, setAccount] = useState<ChatmockAccount | null>(null);
  const [login, setLogin] = useState<ChatmockLoginState | null>(null);
  const [subscriptions, setSubscriptions] = useState<CliproxyStatus | null>(null);
  const [subscriptionError, setSubscriptionError] = useState<string | null>(null);
  const subscriptionRead = useRef(0);
  const [chatgptAccounts, setChatgptAccounts] = useState<ChatgptAccountRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<
    | "login"
    | "cancel"
    | "signout"
    | "add"
    | `forget:${string}`
    | `switch:${string}`
    | `activate:${string}`
    | `drop:${string}`
    | null
  >(null);
  /**
   * A subscription sign-in opened in another tab.
   *
   * `replacing` is what makes this a switch rather than a second account: the
   * old credential is removed only once a *different* one has landed, so a
   * cancelled or failed sign-in costs nothing. `before` is the set of files
   * that existed when the flow started, which is how "a different one landed"
   * is recognised — re-authorising the same account rewrites the same filename
   * and must not delete anything.
   */
  const [subscriptionLogin, setSubscriptionLogin] = useState<{
    provider: string;
    label: string;
    url: string | null;
    state: string;
    flow: "redirect" | "device" | "local";
    userCode?: string;
    replacing: string | null;
    before: string[];
  } | null>(null);
  /** The account a Sign out click is waiting for confirmation on. */
  const [confirmingSignOut, setConfirmingSignOut] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);
  /**
   * How many ChatGPT accounts existed when the current sign-in started. The
   * OAuth page reuses whatever ChatGPT session the browser already has, so
   * "add another" quite often lands on the account that was already there —
   * this is what lets the panel say which of the two happened instead of
   * claiming an account was added when none was.
   */
  const chatgptCountRef = useRef(0);
  /** Guards the unobserved-sign-in reconcile so it runs at most once per mount. */
  const reconciledRef = useRef(false);

  const applyPayload = useCallback((payload: AccountPayload) => {
    if (payload.account) setAccount(payload.account);
    if (payload.login) setLogin(payload.login);
  }, []);

  const refresh = useCallback(async (force = false) => {
    try {
      const response = await fetchCachedSettings("/api/chatmock/account", { force });
      const payload = (await response.json().catch(() => ({}))) as AccountPayload;
      if (!response.ok) throw new Error(payload.error ?? "The ChatGPT account could not be read.");
      applyPayload(payload);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The ChatGPT account could not be read.");
    } finally {
      setLoading(false);
    }
  }, [applyPayload]);

  const refreshChatgptAccounts = useCallback(
    async (force = false): Promise<ChatgptAccountRow[]> => {
      try {
        const response = await fetchCachedSettings("/api/chatmock/accounts", { force });
        if (!response.ok) return [];
        const payload = await response.json();
        if (!Array.isArray(payload?.accounts)) return [];
        const accounts = payload.accounts as ChatgptAccountRow[];
        setChatgptAccounts(accounts);
        chatgptCountRef.current = accounts.length;
        return accounts;
      } catch {
        // The primary account still renders from /api/chatmock/account.
        return [];
      }
    },
    [],
  );

  const refreshSubscriptions = useCallback(async (force = false, afterInstall = false): Promise<CliproxyStatus | null> => {
    const read = ++subscriptionRead.current;
    let status: CliproxyStatus | null = null;
    let failure: string | null = null;
    setSubscriptionError(null);
    if (afterInstall) {
      setSubscriptions(null);
      invalidateSettingsCache("/api/cliproxy/status");
    }
    try {
      const response = afterInstall
        ? await fetchCachedSettings("/api/cliproxy/status?refresh=1", { force: true })
        : await fetchCachedSettings("/api/cliproxy/status", { force });
      status = await subscriptionStatus(response);
    } catch {
      // The CLI owns its own accounts. A failed proxy overview must not take
      // away Claude sign-in or the first-use installer.
      if (read !== subscriptionRead.current) return null;
      try {
        const url = "/api/cliproxy/status?provider=claude" + (afterInstall ? "&refresh=1" : "");
        status = await subscriptionStatus(await readTerminalData(url, AbortSignal.timeout(35_000)));
        failure = "Other subscription accounts could not be checked.";
      } catch {
        failure = "Subscription accounts could not be checked.";
      }
    }
    if (read === subscriptionRead.current) {
      setSubscriptions(status);
      setSubscriptionError(failure);
    }
    return status;
  }, []);

  // Claude sign-in drives the official Claude Code CLI; Optional components installs it.
  const recheckClaude = useCallback(() => { void refreshSubscriptions(true, true); }, [refreshSubscriptions]);
  const claudeInstall = useOptionalComponentInstall("claude-code", recheckClaude);

  useEffect(() => {
    void refresh();
    void refreshSubscriptions();
    void refreshChatgptAccounts();
  }, [refresh, refreshSubscriptions, refreshChatgptAccounts]);

  /**
   * Pick up an account connected elsewhere on the same page.
   *
   * The providers section below is mounted beside this list rather than on a
   * tab of its own, so nothing here remounts when something changes down there.
   * A connected account announces itself for the model pickers; the same
   * announcement is what tells this list it has a new row.
   */
  useEffect(() => {
    const handler = () => {
      void refresh();
      void refreshSubscriptions();
      void refreshChatgptAccounts();
    };
    window.addEventListener(ASSISTANT_MODELS_CHANGED_EVENT, handler);
    return () => window.removeEventListener(ASSISTANT_MODELS_CHANGED_EVENT, handler);
  }, [refresh, refreshSubscriptions, refreshChatgptAccounts]);

  // While the browser half of the flow is open, poll until ChatMock's login
  // process exits so the panel reports the new account without a manual reload.
  useEffect(() => {
    if (login?.status !== "awaiting_authorization") {
      if (pollRef.current !== null) {
        window.clearInterval(pollRef.current);
        pollRef.current = null;
      }
      return;
    }
    pollRef.current = window.setInterval(() => {
      void (async () => {
        const response = await fetch("/api/chatmock/account/login", { cache: "no-store" });
        const payload = (await response.json().catch(() => ({}))) as AccountPayload;
        applyPayload(payload);
        if (payload.login?.status === "completed") {
          invalidateSettingsCache("/api/chatmock/account", "/api/chatmock/accounts");
          const before = chatgptCountRef.current;
          const after = await refreshChatgptAccounts(true);
          setNotice(
            after.length > before
              ? "Account added. Requests use one account until its quota runs out, then step to the next."
              : "Signed in. New requests will use this account.",
          );
        } else if (payload.login?.status === "failed") {
          setError(payload.login.error ?? "The sign-in did not complete.");
        }
      })();
    }, POLL_INTERVAL_MS);
    return () => {
      if (pollRef.current !== null) {
        window.clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [login?.status, applyPayload, refreshChatgptAccounts]);

  /**
   * Pull ChatMock's copy of the subscription model list back in line.
   *
   * That catalog is a snapshot taken when an account signs in, so removing or
   * replacing one leaves every model picker offering models the proxy can no
   * longer serve. The sign-in poll below already syncs; sign-out and switch
   * have to do the same or they only half-happen.
   */
  const syncSubscriptionModels = useCallback(async () => {
    try {
      const response = await fetch("/api/cliproxy/sync", { method: "POST" });
      if (response.ok) notifyAssistantModelsChanged();
    } catch {
      // Not worth surfacing: the reconcile below retries on the next open.
    }
  }, []);

  /**
   * Reconcile a sign-in that completed while nobody was watching.
   *
   * The poll below only runs while this list is mounted. A sign-in finished
   * after settings were closed — or in a previous session — leaves the
   * credential stored in the proxy but its models absent from ChatMock, so the
   * account reads as connected and nothing works. Syncing once per mount,
   * whenever the proxy reports both accounts and models, makes that
   * self-correcting; this used to be the subscription proxy card's only
   * irreplaceable job.
   */
  useEffect(() => {
    if (reconciledRef.current) return;
    if (!subscriptions?.running || subscriptions.models.length === 0) return;
    if (!subscriptions.accounts.length) return;

    reconciledRef.current = true;
    void syncSubscriptionModels();
  }, [subscriptions, syncSubscriptionModels]);

  /**
   * Finish a subscription sign-in, and a switch along with it.
   *
   * The proxy stores one file per account, so signing in again *adds* rather
   * than replaces — which is exactly what "Add another" wants. Removing the old
   * credential here — after a different one has appeared, never before — is
   * what turns the same flow into a switch, without a window where the reader
   * has no account at all.
   */
  useEffect(() => {
    if (!subscriptionLogin) return;
    const loginState = subscriptionLogin.state;

    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const response = await fetch(
            `/api/cliproxy/login?state=${encodeURIComponent(subscriptionLogin.state)}`,
            { cache: "no-store" },
          );
          const payload = await response.json().catch(() => ({}));
          if (!response.ok && subscriptionLogin.flow === "local") {
            setSubscriptionLogin(null);
            setError(payload.error ?? "Claude sign-in ended before the account connected.");
            return;
          }
          if (!payload.complete) return;

          const { label, provider, replacing, before } = subscriptionLogin;
          setSubscriptionLogin(null);

          const fresh = await refreshSubscriptions(true);
          const landed = (fresh?.accounts ?? []).some(
            (entry) => entry.provider === provider && !before.includes(entry.file),
          );

          if (replacing && landed) {
            const removed = await fetch(
              `/api/cliproxy/accounts?file=${encodeURIComponent(replacing)}`,
              { method: "DELETE" },
            );
            if (removed.ok) {
              await refreshSubscriptions(true);
              await syncSubscriptionModels();
              setNotice(`${label} switched to the new account.`);
              return;
            }
            const detail = await removed.json().catch(() => ({}));
            setError(detail.error ?? "The previous account could not be removed.");
            return;
          }

          // A fresh sign-in becomes the account that serves, as it does for
          // ChatGPT (where the login flow writes the primary credential).
          // The one it joins stays signed in, one Switch away.
          const added = (fresh?.accounts ?? []).find(
            (entry) => entry.provider === provider && !before.includes(entry.file),
          );
          const joinsSibling =
            added !== undefined &&
            (fresh?.accounts ?? []).some(
              (entry) => entry.provider === provider && entry.file !== added.file,
            );
          if (added && joinsSibling && provider !== "claude") {
            await fetch("/api/cliproxy/accounts", {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ file: added.file }),
            }).catch(() => undefined);
            await refreshSubscriptions(true);
          }

          await syncSubscriptionModels();
          setNotice(
            landed ? `${label} connected.` : provider === "claude"
              ? "That Anthropic account is already connected."
              : `${label} re-authorised on the same account.`,
          );
        } catch {
          // Transient: keep polling until the sign-in lands or is cancelled.
        }
      })();
    }, POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
      void fetch(`/api/cliproxy/login?state=${encodeURIComponent(loginState)}`, {
        method: "DELETE",
        cache: "no-store",
        keepalive: true,
      }).catch(() => undefined);
    };
  }, [subscriptionLogin, refreshSubscriptions, syncSubscriptionModels]);

  /**
   * Start the OAuth flow for a subscription account.
   *
   * `replacing` names the credential this is meant to take the place of; the
   * effect above removes it only once a different account has landed. Passing
   * null is the plain "add" case, which is how a vendor ends up with two.
   */
  async function startSubscriptionLogin(
    providerId: string,
    label: string,
    replacing: string | null,
  ) {
    setBusy(replacing ? `switch:${replacing}` : "login");
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/cliproxy/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: providerId }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error ?? "The sign-in could not be started.");
      invalidateSettingsCache("/api/cliproxy/status");

      setSubscriptionLogin({
        provider: providerId,
        label,
        url: payload.url,
        state: payload.state,
        flow: payload.flow === "local" ? "local" : payload.flow === "device" ? "device" : "redirect",
        ...(payload.userCode ? { userCode: payload.userCode } : {}),
        replacing,
        before: (subscriptions?.accounts ?? []).map((entry) => entry.file),
      });
      if (payload.url) window.open(payload.url, "_blank", "noopener,noreferrer");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The sign-in could not be started.");
    } finally {
      setBusy(null);
    }
  }

  /**
   * Make one subscription account the one its provider serves from. Nothing
   * is removed and no OAuth runs, so this needs no confirmation: switching
   * back is the same click on the other row.
   */
  async function activateSubscriptionAccount(file: string, label: string) {
    setBusy(`activate:${file}`);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/cliproxy/accounts", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error ?? "That account could not be made the active one.");
      }
      const fresh = await refreshSubscriptions(true);
      const chosen = fresh?.accounts.find(entry => entry.file === file);
      setNotice(chosen?.preferred && !chosen.active
        ? `${label} will serve again when its usage limit resets.`
        : `${label} is now the active account.`);
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "That account could not be made the active one.",
      );
    } finally {
      setBusy(null);
    }
  }

  /** Remove a subscription credential. Confirmed by the caller; not undoable. */
  async function signOutSubscription(file: string, label: string) {
    setBusy(`drop:${file}`);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/cliproxy/accounts?file=${encodeURIComponent(file)}`,
        { method: "DELETE" },
      );
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error ?? "That account could not be signed out.");
      }
      await refreshSubscriptions(true);
      await syncSubscriptionModels();
      setNotice(`${label} signed out. Its models are no longer available.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "That account could not be signed out.");
    } finally {
      setConfirmingSignOut(null);
      setBusy(null);
    }
  }

  /**
   * Sign in to an additional ChatGPT account.
   *
   * The login flow always writes `auth.json`, so signing in again would replace
   * the current account. Preserving it first turns the same flow into "add",
   * and requests then step to a sibling when one account's plan window is spent.
   */
  async function addChatgptAccount() {
    setBusy("add");
    setError(null);
    setNotice(null);
    try {
      const kept = await fetch("/api/chatmock/accounts", { method: "POST" });
      if (!kept.ok) {
        const payload = await kept.json().catch(() => ({}));
        throw new Error(payload.error ?? "The current account could not be kept.");
      }
      invalidateSettingsCache("/api/chatmock/accounts");
      await startLogin();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The account could not be added.");
      setBusy(null);
    }
  }

  /**
   * Make a ChatGPT account the one requests go to. ChatMock swaps which
   * credential `auth.json` holds (keeping the old primary as a sibling) and
   * clears the account's quota cooldown, so a primary that was being stepped
   * over for an exhausted window can be chosen back deliberately. The list is
   * the same set of accounts with the green dot moved.
   */
  async function activateChatgptAccount(key: string, label: string) {
    setBusy(`activate:${key}`);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(`/api/chatmock/accounts?key=${encodeURIComponent(key)}`, {
        method: "PATCH",
      });
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        wasResting?: { reason: string; remainingSeconds: number } | null;
      };
      if (!response.ok) {
        throw new Error(payload.error ?? "That account could not be made the active one.");
      }
      invalidateSettingsCache("/api/chatmock/account", "/api/chatmock/accounts");
      await refreshChatgptAccounts(true);
      await refresh(true);
      // Switching clears the account's rest, but it does not refill the plan.
      // The choice sticks either way; if the window really is still spent,
      // the next request is refused, a sibling stands in, and it resumes on
      // its own at the reset — say so, or the stand-in looks like a failure.
      const rest = payload.wasResting;
      setNotice(
        rest
          ? `${label} is the active account and will be tried on the next request. It last reported "${rest.reason}" (resets in ${formatRest(rest.remainingSeconds)}); if that still holds, another account stands in until then.`
          : `${label} is now the active account.`,
      );
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "That account could not be made the active one.",
      );
    } finally {
      setBusy(null);
    }
  }

  /**
   * Drop one of the additional ChatGPT accounts. The primary is signed out
   * through the flow below instead, which archives its credential rather than
   * deleting it.
   */
  async function forgetChatgptAccount(key: string, label: string) {
    setBusy(`forget:${key}`);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/chatmock/accounts?key=${encodeURIComponent(key)}`,
        { method: "DELETE" },
      );
      if (!response.ok) throw new Error("That account could not be removed.");
      await refreshChatgptAccounts(true);
      setNotice(`${label} signed out.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "That account could not be removed.");
    } finally {
      setConfirmingSignOut(null);
      setBusy(null);
    }
  }

  async function startLogin() {
    setBusy("login");
    setError(null);
    setNotice(null);
    chatgptCountRef.current = chatgptAccounts.length;
    try {
      const response = await fetch("/api/chatmock/account/login", { method: "POST" });
      const payload = (await response.json().catch(() => ({}))) as AccountPayload;
      applyPayload(payload);
      invalidateSettingsCache("/api/chatmock/account");
      if (!response.ok || payload.login?.status === "failed") {
        throw new Error(payload.login?.error ?? payload.error ?? "The sign-in could not be started.");
      }
      if (payload.login?.authorizationUrl) {
        window.open(payload.login.authorizationUrl, "_blank", "noopener,noreferrer");
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The sign-in could not be started.");
    } finally {
      setBusy(null);
    }
  }

  async function cancelLogin() {
    setBusy("cancel");
    try {
      const response = await fetch("/api/chatmock/account/login", { method: "DELETE" });
      applyPayload((await response.json().catch(() => ({}))) as AccountPayload);
      invalidateSettingsCache("/api/chatmock/account");
      setNotice(null);
    } finally {
      setBusy(null);
    }
  }

  /** Sign out of the primary ChatGPT account, keeping its credential aside. */
  async function signOut() {
    setBusy("signout");
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/chatmock/account", { method: "DELETE" });
      const payload = (await response.json().catch(() => ({}))) as AccountPayload;
      applyPayload(payload);
      if (!response.ok) {
        throw new Error(payload.detail ?? payload.error ?? "The account could not be signed out.");
      }
      invalidateSettingsCache("/api/chatmock/account", "/api/chatmock/accounts");
      const remaining = await refreshChatgptAccounts(true);
      setNotice(
        remaining.length
          ? "Signed out. Requests now use the next ChatGPT account in the list."
          : payload.archivedPath
            ? `Signed out. The previous credentials were kept at ${payload.archivedPath}.`
            : "Signed out.",
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The account could not be signed out.");
    } finally {
      setConfirmingSignOut(null);
      setBusy(null);
    }
  }

  const awaiting = login?.status === "awaiting_authorization";
  const subscriptionAccounts = subscriptions?.accounts ?? [];
  const providers = subscriptions?.providers ?? [{ ...CLAUDE_PROVIDER, connected: false }];
  const proxyRunning = subscriptions?.running === true;
  const pendingSignIn = awaiting || subscriptionLogin !== null;
  /**
   * ChatMock's own list is authoritative — it is the one that knows about the
   * additional accounts. `/api/chatmock/account` reads `auth.json` from disk
   * and is the fallback for the case where ChatMock is not answering, so the
   * panel never claims you are signed out because a sidecar is down.
   */
  const chatgptRows: ChatgptAccountRow[] = chatgptAccounts.length
    ? chatgptAccounts
    : account?.signedIn
      ? [
          {
            key: "primary",
            email: account.email,
            plan: account.plan,
            primary: true,
            active: true,
            standIn: null,
            serving: true,
            connectedAt: account.lastRefresh,
            available: true,
            cooldownSeconds: 0,
            cooldownReason: null,
          },
        ]
      : [];
  const chronologicalChatgptRows = chronological(chatgptRows);
  const subscriptionGroups = providers
    .map((provider) => ({
      provider,
      accounts: chronological(
        subscriptionAccounts.filter((subscription) => subscription.provider === provider.id),
      ),
    }))
    .filter((group) => group.accounts.length > 0);

  return (
    <div className="space-y-3">
      <ul className="space-y-2">
        {/* A provider owns one surface. Its accounts sit inside in the order
            they were connected, so a second credential reads as a sibling
            rather than as a duplicate vendor. */}
        {chronologicalChatgptRows.length > 0 ? (
          <li className="neu-surface-subtle overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-surface)]">
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <p className="text-sm font-medium text-[var(--ink-heading)]">OpenAI</p>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => void addChatgptAccount()}
                  disabled={busy !== null || pendingSignIn}
                  className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink)] transition hover:bg-[var(--paper-strong)] disabled:cursor-not-allowed disabled:opacity-55"
                >
                  {busy === "add" ? "Starting." : "Add another"}
                </button>
              </div>
            </div>
            <ul className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
              {chronologicalChatgptRows.map((row) => {
                const confirmKey = `chatgpt:${row.key}`;
                const confirming = confirmingSignOut === confirmKey;
                const dropping = busy === "signout" || busy === `forget:${row.key}`;
                const activating = busy === `activate:${row.key}`;
                const label = row.email ?? "ChatGPT";
                return (
                  <li
                    key={row.key}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-xs text-[var(--ink-muted)]">
                        {row.email ?? "Signed in with ChatGPT"}
                      </p>
                      {!row.available ? (
                        <p className="truncate text-[11px] text-[var(--standby)]">
                          {describeRest(row.cooldownReason, row.cooldownSeconds, row.standIn)}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <ConnectionDot state={row.active ? "active" : "standby"} />
                      {/* Switch makes another account the choice; on the
                          chosen account while it rests the same call is
                          "try it now" — the plan may have been topped up. */}
                      {(!row.active || !row.available) && !confirming ? (
                        <button
                          type="button"
                          onClick={() => void activateChatgptAccount(row.key, label)}
                          disabled={busy !== null || pendingSignIn}
                          className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink)] transition hover:bg-[var(--paper-strong)] disabled:cursor-not-allowed disabled:opacity-55"
                        >
                          {activating
                            ? row.active
                              ? "Trying."
                              : "Switching."
                            : row.active
                              ? "Try again"
                              : "Switch"}
                        </button>
                      ) : null}
                      {confirming ? (
                        <>
                          <span className="text-xs text-[var(--ink-muted)]">Sign out?</span>
                          <button
                            type="button"
                            onClick={() =>
                              void (row.primary
                                ? signOut()
                                : forgetChatgptAccount(row.key, label))
                            }
                            disabled={busy !== null}
                            className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--danger)] transition hover:bg-[var(--paper-strong)] disabled:opacity-50"
                          >
                            {dropping ? "Signing out." : "Confirm"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmingSignOut(null)}
                            disabled={busy !== null}
                            className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink-muted)] transition hover:text-[var(--ink)] disabled:opacity-50"
                          >
                            Keep
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmingSignOut(confirmKey)}
                          disabled={busy !== null || pendingSignIn}
                          className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink-muted)] transition hover:text-[var(--ink)] disabled:opacity-50"
                        >
                          Sign out
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </li>
        ) : null}

        {/* Nothing signed in at OpenAI. Still a row rather than an absence: it
            is the one account Breadboard cannot reach GPT models without. */}
        {loading && chatgptRows.length === 0 ? (
          <li className="text-sm text-[var(--ink-muted)]">Checking OpenAI accounts.</li>
        ) : chatgptRows.length === 0 ? (
          <li className="neu-surface-subtle flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--line)] bg-[var(--paper-surface)] p-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-[var(--ink-heading)]">OpenAI</p>
              <p className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                Not signed in — Breadboard needs this to reach GPT models.
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <ConnectionDot state="off" />
              <button
                type="button"
                onClick={() => void startLogin()}
                disabled={busy !== null || pendingSignIn}
                className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink)] transition hover:bg-[var(--paper-strong)] disabled:cursor-not-allowed disabled:opacity-55"
              >
                {busy === "login" ? "Starting." : "Sign in"}
              </button>
            </div>
          </li>
        ) : null}

        {/* The same OpenAI plan reached through chatgpt.com in a browser tab.
            Its own row because it is a separate sign-in with separate models
            and limits, not a second credential for the OAuth account above. */}
        <SettingsOpenaiWeb />
        <SettingsOpenaiWeb site="google" />

        {/* Everything signed in through the subscription proxy. The provider
            header adds a sibling; Switch sits on each waiting account and
            makes it the one that serves; Sign out stays on each account
            because it removes that specific credential and cannot be undone
            without redoing OAuth. A vendor that holds one account at a time
            keeps Switch in its header, where it re-signs-in as someone else. */}
        {subscriptionGroups.map(({ provider, accounts }) => {
          const supportsMultiple = provider?.singleAccount !== true;
          const switchAccount = accounts[accounts.length - 1];
          const switching = busy === `switch:${switchAccount.file}`;
          // More than one active credential means the proxy is spreading
          // requests over them (the state before Switch existed). Every row
          // then offers Switch, each meaning "make this the only one".
          const activeCount = accounts.filter((entry) => entry.active).length;
          return (
            <li
              key={provider.id}
              className="neu-surface-subtle overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-surface)]"
            >
              <div className="flex items-center justify-between gap-3 px-4 py-3">
                <p className="text-sm font-medium text-[var(--ink-heading)]">
                  {provider.vendorLabel}
                </p>
                <div className="flex shrink-0 items-center gap-2">
                  {supportsMultiple ? null : (
                    <button
                      type="button"
                      onClick={() =>
                        void startSubscriptionLogin(
                          provider.id,
                          provider.vendorLabel,
                          switchAccount.file,
                        )
                      }
                      disabled={busy !== null || pendingSignIn}
                      className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink)] transition hover:bg-[var(--paper-strong)] disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      {switching ? "Starting." : "Switch"}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      void startSubscriptionLogin(provider.id, provider.vendorLabel, null)
                    }
                    disabled={!supportsMultiple || busy !== null || pendingSignIn}
                    title={
                      supportsMultiple
                        ? undefined
                        : `${provider.vendorLabel} supports one account at a time.`
                    }
                    className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink)] transition hover:bg-[var(--paper-strong)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {busy === "login" ? "Starting." : "Add another"}
                  </button>
                </div>
              </div>
              <ul className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
                {accounts.map((subscription) => {
                  const dropping = busy === `drop:${subscription.file}`;
                  const activating = busy === `activate:${subscription.file}`;
                  const confirming =
                    confirmingSignOut === `cliproxy:${subscription.file}`;
                  const canSwitch = subscription.preferred === undefined
                    ? !subscription.active || activeCount > 1 : !subscription.preferred;
                  return (
                    <li
                      key={subscription.file}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <p className="min-w-0 truncate text-xs text-[var(--ink-muted)]">
                        {subscription.account}
                        {subscription.preferred && accounts.length > 1 ? " · Preferred" : ""}
                        {subscription.resetAt && subscription.resetAt > Date.now()
                          ? ` · Usage limit reached · retry in ${formatRest((subscription.resetAt - Date.now()) / 1000)}`
                          : null}
                      </p>
                      <div className="flex shrink-0 items-center gap-2">
                        <ConnectionDot state={subscription.active ? "active" : "standby"} />
                        {canSwitch && !confirming ? (
                          <button
                            type="button"
                            onClick={() =>
                              void activateSubscriptionAccount(
                                subscription.file,
                                subscription.account,
                              )
                            }
                            disabled={busy !== null || pendingSignIn}
                            className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink)] transition hover:bg-[var(--paper-strong)] disabled:cursor-not-allowed disabled:opacity-55"
                          >
                            {activating ? "Switching." : "Switch"}
                          </button>
                        ) : null}
                        {confirming ? (
                          <>
                            <span className="text-xs text-[var(--ink-muted)]">Sign out?</span>
                            <button
                              type="button"
                              onClick={() =>
                                void signOutSubscription(
                                  subscription.file,
                                  subscription.vendorLabel,
                                )
                              }
                              disabled={busy !== null}
                              className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--danger)] transition hover:bg-[var(--paper-strong)] disabled:opacity-50"
                            >
                              {dropping ? "Signing out." : "Confirm"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmingSignOut(null)}
                              disabled={busy !== null}
                              className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink-muted)] transition hover:text-[var(--ink)] disabled:opacity-50"
                            >
                              Keep
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              setConfirmingSignOut(`cliproxy:${subscription.file}`)
                            }
                            disabled={busy !== null || pendingSignIn}
                            className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink-muted)] transition hover:text-[var(--ink)] disabled:opacity-50"
                          >
                            Sign out
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </li>
          );
        })}

        {/* Providers without an account stay in this list so removing the
            separate add-account picker does not remove their connection path. */}
        {providers
          .filter((provider) => !provider.connected)
          .map((provider) => (
            <li
              key={`provider:${provider.id}`}
              className="neu-surface-subtle flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--line)] bg-[var(--paper-surface)] p-4"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-[var(--ink-heading)]">
                  {provider.vendorLabel}
                </p>
                <p className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                  {provider.description}
                </p>
                {provider.id === "claude" && claudeInstall.message && !subscriptions?.claudeInstalled ? (
                  <p role="status" className={`mt-1 text-xs ${claudeInstall.failed ? "text-[var(--danger)]" : "text-[var(--ink-muted)]"}`}>
                    {claudeInstall.message}
                  </p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {provider.id === "claude" && (!subscriptions || subscriptions.claudeStatusError) ? (
                  <span className="text-xs text-[var(--ink-muted)]">
                    {subscriptions?.claudeStatusError || subscriptionError ? "Status unavailable" : "Checking Claude Code…"}
                  </span>
                ) : provider.id === "claude" && !subscriptions?.claudeInstalled ? (
                  <button
                    type="button"
                    onClick={() => void claudeInstall.start()}
                    disabled={claudeInstall.busy}
                    className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink)] transition hover:bg-[var(--paper-strong)] disabled:opacity-55"
                  >
                    {claudeInstall.busy ? "Installing Claude Code…" : "Install Claude Code"}
                  </button>
                ) : (
                  <>
                    <ConnectionDot state="off" />
                    <button
                      type="button"
                      onClick={() => void startSubscriptionLogin(provider.id, provider.vendorLabel, null)}
                      disabled={(provider.id !== "claude" && !proxyRunning) || busy !== null || pendingSignIn}
                      className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink)] transition hover:bg-[var(--paper-strong)] disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      {busy === "login" ? "Starting." : "Connect"}
                    </button>
                  </>
                )}
              </div>
            </li>
          ))}
      </ul>

      {subscriptionError || subscriptions?.claudeStatusError ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
          <span role="alert">{[subscriptions?.claudeStatusError, subscriptionError].filter(Boolean).join(" ")}</span>
          <button type="button" className="neu-button rounded-lg px-3 py-1.5" onClick={() => void refreshSubscriptions(true)}>
            Retry account check
          </button>
        </div>
      ) : null}

      {!proxyRunning && providers.some((provider) => provider.id !== "claude" && !provider.connected) ? (
        <p className="text-[11px] leading-5 text-[var(--ink-muted)]">
          The subscription proxy is unavailable. Restart Breadboard to reconnect it.
        </p>
      ) : null}

      {awaiting ? (
        <div className="neu-inset rounded-xl border border-[var(--line)] bg-[var(--paper-strong)] p-3">
          <p className="text-xs font-medium text-[var(--ink-heading)]">
            Waiting for authorization
          </p>
          <p className="mt-1 text-[11px] leading-5 text-[var(--ink-muted)]">
            Finish signing in in your browser. Choose the ChatGPT account you want to connect.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {login?.authorizationUrl ? (
              <a
                href={login.authorizationUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs font-medium text-[var(--ink)] transition hover:bg-[var(--paper-strong)]"
              >
                Reopen the authorization page
              </a>
            ) : null}
            <button
              type="button"
              onClick={() => void cancelLogin()}
              disabled={busy === "cancel"}
              className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink-muted)] transition hover:text-[var(--ink)] disabled:opacity-50"
            >
              {busy === "cancel" ? "Cancelling." : "Cancel"}
            </button>
          </div>
        </div>
      ) : null}

      {subscriptionLogin ? (
        <div className="neu-inset rounded-xl border border-[var(--line)] bg-[var(--paper-strong)] p-3">
          <p className="text-xs font-medium text-[var(--ink-heading)]">
            Waiting for {subscriptionLogin.label}
          </p>
          {subscriptionLogin.flow === "local" ? (
            <p className="mt-1 text-xs text-[var(--ink-muted)]">
              Finish signing in with the account you want to add in the browser Claude Code opens on this PC.
            </p>
          ) : subscriptionLogin.flow === "device" && subscriptionLogin.userCode ? (
            <p className="mt-1 text-[11px] leading-5 text-[var(--ink-muted)]">
              Enter this code on the page that opened:{" "}
              <span className="font-mono text-sm text-[var(--ink-heading)]">
                {subscriptionLogin.userCode}
              </span>
            </p>
          ) : (
            <p className="mt-1 text-[11px] leading-5 text-[var(--ink-muted)]">
              Approve the sign-in in the tab that just opened.
              {subscriptionLogin.replacing
                ? " The account you are replacing stays signed in until the new one lands, so cancelling costs nothing."
                : ""}
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {subscriptionLogin.url && <a
              href={subscriptionLogin.url}
              target="_blank"
              rel="noopener noreferrer"
              className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink)] transition hover:bg-[var(--paper-strong)]"
            >
              Reopen the sign-in page
            </a>}
            <button
              type="button"
              onClick={() => setSubscriptionLogin(null)}
              className="neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink-muted)] transition hover:text-[var(--ink)]"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {notice ? (
        <p className="text-xs leading-5 text-[var(--botanical)]" role="status">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className="text-xs leading-5 text-[var(--danger)]" role="alert">
          {error.replace(/\b(?:the )?ChatMock sign-in/gi, "The sign-in")}
        </p>
      ) : null}

      {/* No standing footnote. The port number and "no restart needed" were
          implementation notes about flows the buttons above already run and
          finish on their own — true, and never once actionable. What is left
          appears only when it applies to this machine. */}
      {account?.fallbackProfiles.length ? (
        <p className="border-t border-[var(--line)] pt-3 text-[11px] leading-5 text-[var(--ink-muted)]">
          Signing out of ChatGPT falls back to another profile already on this machine:{" "}
          <span className="break-all font-mono">{account.fallbackProfiles.join(", ")}</span>
        </p>
      ) : null}
    </div>
  );
}
