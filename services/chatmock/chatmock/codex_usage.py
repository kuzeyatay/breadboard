from __future__ import annotations

"""OpenAI's own usage report for a ChatGPT account, reserve pool included.

The rate-limit headers ChatMock captures on every reply (`limits.py`) say how
much of the plan's windows is spent, and nothing more. They are silent about
what OpenAI does once a window closes: a paid plan is not cut off, it is moved
onto a **reserve** — a separate weekly allowance metered against
`gpt-reserve` and served by a smaller model (`gpt-5.6-luna` at the time of
writing). The ChatGPT app shows a banner for this ("You're now using Luna, a
faster model for simpler tasks"); Breadboard could not, because the header
snapshot never mentions it.

`GET https://chatgpt.com/backend-api/wham/usage` is what the app reads. It
costs no quota, names the plan, both windows, every additional pool with the
model it serves, the banner, and the credit balance. This module fetches it for
one signed-in account and reduces it to the shape the dashboard already draws
(`primary` / `secondary` windows), adding a `reserve` block beside them.
"""

from datetime import datetime, timezone
from math import isfinite
from typing import Any, Dict, Optional

import requests

from .utils import load_chatgpt_tokens

USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"

#: Banked rate-limit resets ("1 reset available" in the ChatGPT and Codex
#: apps). A reset is a one-time credit OpenAI grants an account; redeeming it
#: restores that account's spent plan windows at once. Listing costs nothing,
#: consuming spends the credit, and neither shows up in the header snapshot —
#: so without these the dashboard can neither show a reset nor use one.
RESET_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"
RESET_CONSUME_URL = f"{RESET_CREDITS_URL}/consume"

#: The pool OpenAI moves a spent plan onto. Reserve rows are recognised by
#: this name; the model they serve comes from the payload, not from here.
RESERVE_LIMIT_NAME = "gpt-reserve"


class CodexUsageError(RuntimeError):
    """The report could not be read — no credentials, or upstream refused."""


def _number(value: Any) -> Optional[float]:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return float(value.strip())
        except ValueError:
            return None
    return None


def _window(value: Any) -> Optional[Dict[str, Any]]:
    """One `*_window` object as the dashboard's `UsageLimitWindow`."""
    if not isinstance(value, dict):
        return None
    used = _number(value.get("used_percent"))
    if used is None:
        return None
    window: Dict[str, Any] = {"used_percent": max(0.0, min(100.0, used))}
    seconds = _number(value.get("limit_window_seconds"))
    if seconds is not None and seconds > 0:
        window["window_minutes"] = int(seconds // 60)
    resets = _number(value.get("reset_after_seconds"))
    if resets is not None:
        window["resets_in_seconds"] = max(0, int(resets))
    # Keep the vendor's absolute timestamp, as Code Notch does through Codex's
    # app server. A countdown may be absent or older than this reset time.
    reset_at = _number(value.get("reset_at"))
    if reset_at is not None and isfinite(reset_at) and 0 < reset_at <= 8_640_000_000_000:
        window["resets_at"] = reset_at
    return window


def _limit(value: Any) -> Dict[str, Any]:
    """A `rate_limit` object: both windows plus its allowed/reached flags."""
    record = value if isinstance(value, dict) else {}
    return {
        "allowed": record.get("allowed") is not False,
        "limit_reached": record.get("limit_reached") is True,
        "primary": _window(record.get("primary_window")),
        "secondary": _window(record.get("secondary_window")),
    }


def _reserve(raw: Dict[str, Any], plan_reached: bool) -> Optional[Dict[str, Any]]:
    """The reserve pool, if the account has one.

    `active` is the claim the user actually wants to see: the plan window is
    closed and requests are being served from the reserve. OpenAI says so with
    an upsell banner typed `luna_reserve`; when the banner is absent (the
    payload has been seen without it right after the window closes) the same
    conclusion follows from the plan being spent while the reserve still has
    room.
    """
    pools = raw.get("additional_rate_limits")
    if not isinstance(pools, list):
        return None
    for pool in pools:
        if not isinstance(pool, dict):
            continue
        name = str(pool.get("limit_name") or "").strip()
        if name.lower() != RESERVE_LIMIT_NAME:
            continue
        limit = _limit(pool.get("rate_limit"))
        model = pool.get("normal_model_slug")
        banner = raw.get("rate_limit_upsell")
        banner_type = (
            str(banner.get("banner_type") or "").strip().lower()
            if isinstance(banner, dict)
            else ""
        )
        available = limit["allowed"] and not limit["limit_reached"]
        active = available and (banner_type.endswith("_reserve") or plan_reached)
        return {
            "name": name,
            "model": model if isinstance(model, str) and model.strip() else None,
            "active": active,
            "allowed": limit["allowed"],
            "limit_reached": limit["limit_reached"],
            "primary": limit["primary"],
            "secondary": limit["secondary"],
        }
    return None


def _banner(raw: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    banner = raw.get("rate_limit_upsell")
    if not isinstance(banner, dict):
        return None
    kind = banner.get("banner_type")
    if not isinstance(kind, str) or not kind.strip():
        return None
    return {
        "type": kind.strip(),
        "title": banner.get("title") if isinstance(banner.get("title"), str) else None,
        "description": (
            banner.get("description") if isinstance(banner.get("description"), str) else None
        ),
    }


def _credits(raw: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    credits = raw.get("credits")
    if not isinstance(credits, dict):
        return None
    return {
        "has_credits": credits.get("has_credits") is True,
        "unlimited": credits.get("unlimited") is True,
        "balance": _number(credits.get("balance")),
    }


def _timestamp(value: Any) -> Optional[str]:
    """An ISO-8601 UTC time from OpenAI's ISO string or epoch seconds."""
    if isinstance(value, str) and value.strip():
        text = value.strip()
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            pass
        else:
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return parsed.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    number = _number(value)
    if number is None or not isfinite(number) or number <= 0:
        return None
    try:
        return datetime.fromtimestamp(number, timezone.utc).isoformat().replace("+00:00", "Z")
    except (OverflowError, OSError, ValueError):
        return None


def _available_count(value: Any) -> Optional[int]:
    count = _number(value)
    if count is None or not isfinite(count) or count < 0:
        return None
    return int(count)


def _resets_summary(raw: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """How many banked resets the usage report says this account holds."""
    credits = raw.get("rate_limit_reset_credits")
    if not isinstance(credits, dict):
        return None
    count = _available_count(credits.get("available_count"))
    return None if count is None else {"available": count}


def normalize_reset_credits(raw: Any) -> Dict[str, Any]:
    """Reduce the reset-credit list to the credits that can still be spent.

    `available` is OpenAI's own count and stays authoritative: the service may
    cap the detail rows, so there can be more credits than rows.
    """
    if not isinstance(raw, dict):
        raise CodexUsageError("The reset report was not a JSON object.")
    rows = raw.get("credits")
    credits = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        credit_id = row.get("id")
        if not isinstance(credit_id, str) or not credit_id.strip():
            continue
        status = row.get("status")
        if isinstance(status, str) and status.strip().lower() != "available":
            continue
        title = row.get("title")
        credits.append(
            {
                "id": credit_id.strip(),
                "title": title.strip() if isinstance(title, str) and title.strip() else None,
                "granted_at": _timestamp(row.get("granted_at")),
                "expires_at": _timestamp(row.get("expires_at")),
            }
        )
    # Spend the credit that expires soonest first; open-ended ones last.
    credits.sort(key=lambda credit: (credit["expires_at"] is None, credit["expires_at"] or ""))
    count = _available_count(raw.get("available_count"))
    return {"available": len(credits) if count is None else count, "credits": credits}


def normalize_codex_usage(raw: Any, captured_at: Optional[datetime] = None) -> Dict[str, Any]:
    """Reduce a `wham/usage` payload to what the dashboard draws."""
    if not isinstance(raw, dict):
        raise CodexUsageError("The usage report was not a JSON object.")
    when = captured_at or datetime.now(timezone.utc)
    plan_limit = _limit(raw.get("rate_limit"))
    email = raw.get("email")
    plan = raw.get("plan_type")
    return {
        "captured_at": when.astimezone(timezone.utc).isoformat(),
        "email": email if isinstance(email, str) else None,
        "plan": plan if isinstance(plan, str) else None,
        "allowed": plan_limit["allowed"],
        "limit_reached": plan_limit["limit_reached"],
        "primary": plan_limit["primary"],
        "secondary": plan_limit["secondary"],
        "reserve": _reserve(raw, plan_limit["limit_reached"]),
        "banner": _banner(raw),
        "credits": _credits(raw),
        "resets": _resets_summary(raw),
    }


def fetch_codex_usage(
    auth: Dict[str, Any],
    auth_path: str,
    *,
    timeout: float = 20.0,
) -> Dict[str, Any]:
    """Read and normalise the report for the account in `auth` (an auth.json bundle)."""
    headers = _headers(auth, auth_path)
    try:
        response = requests.get(USAGE_URL, headers=headers, timeout=timeout)
    except requests.RequestException as exc:
        raise CodexUsageError(f"Could not reach OpenAI's usage report: {exc}") from exc
    return normalize_codex_usage(_answer(response, "usage report"))


def fetch_reset_credits(
    auth: Dict[str, Any],
    auth_path: str,
    *,
    timeout: float = 20.0,
) -> Dict[str, Any]:
    """The banked resets one account can still spend. Reading costs no quota."""
    headers = _headers(auth, auth_path)
    try:
        response = requests.get(RESET_CREDITS_URL, headers=headers, timeout=timeout)
    except requests.RequestException as exc:
        raise CodexUsageError(f"Could not reach OpenAI's reset report: {exc}") from exc
    return normalize_reset_credits(_answer(response, "reset report"))


def consume_reset_credit(
    auth: Dict[str, Any],
    auth_path: str,
    credit_id: str,
    request_id: str,
    *,
    timeout: float = 30.0,
) -> Dict[str, Any]:
    """Spend one banked reset on the account in `auth`.

    `request_id` makes the redemption idempotent: a retry of the same attempt
    must reuse it, so a lost reply cannot spend a second credit. `outcome` is
    OpenAI's own code — `reset` when a credit was spent; anything else (nothing
    to reset, no credit) leaves the balance untouched.
    """
    headers = {**_headers(auth, auth_path), "Content-Type": "application/json"}
    try:
        response = requests.post(
            RESET_CONSUME_URL,
            headers=headers,
            json={"credit_id": credit_id, "redeem_request_id": request_id},
            timeout=timeout,
        )
    except requests.RequestException as exc:
        raise CodexUsageError(f"Could not reach OpenAI's reset service: {exc}") from exc
    payload = _answer(response, "reset service")
    record = payload if isinstance(payload, dict) else {}
    code = record.get("code")
    outcome = code.strip() if isinstance(code, str) and code.strip() else "reset"
    windows = _number(record.get("windows_reset"))
    return {
        "outcome": outcome,
        "consumed": outcome.lower().replace("_", "") in {"reset", "alreadyredeemed"},
        "windows_reset": int(windows) if windows is not None else None,
    }


def _detail(response: Any) -> str:
    """OpenAI's own words for a refusal, when it sent any."""
    try:
        body = response.json()
    except ValueError:
        return ""
    detail = body.get("detail") if isinstance(body, dict) else None
    if isinstance(detail, dict):
        detail = detail.get("message") or detail.get("code")
    return detail.strip()[:200] if isinstance(detail, str) else ""


def _answer(response: Any, what: str) -> Any:
    if response.status_code == 401:
        raise CodexUsageError("OpenAI rejected the account's token; sign in again.")
    if response.status_code >= 400:
        detail = _detail(response)
        raise CodexUsageError(
            f"OpenAI's {what} answered HTTP {response.status_code}"
            + (f": {detail}" if detail else ".")
        )
    try:
        return response.json()
    except ValueError as exc:
        raise CodexUsageError(f"OpenAI's {what} was not JSON.") from exc


def _headers(auth: Dict[str, Any], auth_path: str) -> Dict[str, str]:
    access_token, account_id, _ = load_chatgpt_tokens(selected=(auth, auth_path))
    if not access_token:
        raise CodexUsageError("That account has no usable access token; sign in again.")
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Accept": "application/json",
        "User-Agent": "chatmock",
    }
    if account_id:
        headers["ChatGPT-Account-Id"] = account_id
    return headers
