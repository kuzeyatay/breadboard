"""Read the profile metadata shared with Claude Code's local launcher and settings."""

import json
import os
import re
import time
from datetime import datetime
from pathlib import Path
from uuid import uuid4

PROFILE_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
LIMIT_MESSAGE = re.compile(
    r"(?:you(?:['’]ve| have) (?:hit|reached) (?:your|the) (?:[\w -]+ )?limit\b|"
    r"(?:usage|session|weekly|rate)[ _-]limit(?:[ _-](?:error|reached|exceeded|hit))?\b|"
    r"too many requests\b|\b429\b.{0,24}(?:request|limit))", re.I,
)

# A folder whose sign-in Anthropic no longer accepts: revoked, expired past
# refresh, or invalidated by a newer login. Another account can still answer.
AUTH_MESSAGE = re.compile(
    r"(?:oauth[^.\n]{0,40}(?:revoked|expired|invalid)|authentication_error|authentication_failed|"
    r"invalid (?:api key|bearer token|authentication credentials)|"
    r"token (?:has been |was )?(?:revoked|expired|invalidated)|please run /login|not logged in)",
    re.I,
)

# A Claude Code session exports these to what it runs. A claude started with
# them acts as part of that session (its id, messaging socket and effort).
HOST_SESSION_VARIABLES = (
    "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_HOST_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH", "CLAUDE_EFFORT", "CLAUDE_PID", "CLAUDE_AGENT_SDK_VERSION",
)


def root():
    configured = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude").resolve()
    # A Claude started on one pooled account exports that account's folder as
    # CLAUDE_CONFIG_DIR; whatever it launches must still see the whole pool.
    if (configured.name != "default" and PROFILE_ID.fullmatch(configured.name)
            and configured.parent.name == "accounts" and configured.parent.parent.name == ".breadboard"):
        return configured.parent.parent.parent
    return configured


def signed_in_account(directory, account):
    """The subscription a folder is really signed in to, from Claude Code's
    account record (never its credential). A ``/login`` inside the folder
    changes it without Breadboard's recorded email following."""
    folder = config_dir(directory, account)
    files = [folder / ".claude.json"]
    if account == "default" and folder == (Path.home() / ".claude").resolve():
        files.append(Path.home() / ".claude.json")
    for path in files:
        try:
            record = json.loads(path.read_text(encoding="utf-8")).get("oauthAccount")
        except (OSError, ValueError, AttributeError):
            continue
        if not isinstance(record, dict):
            continue
        email = record.get("emailAddress") if isinstance(record.get("emailAddress"), str) else None
        uuid = record.get("accountUuid") if isinstance(record.get("accountUuid"), str) else None
        if email or uuid:
            return (email or "").strip() or None, (uuid or "").strip() or None
    return None, None


def _read(path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def candidates(directory, *, include_resting=False):
    store = directory / ".breadboard" / "accounts"
    preferred = _read(store / "preferred.json")
    ids = ["default", *sorted(p.stem for p in store.glob("*.json") if PROFILE_ID.fullmatch(p.stem))]
    rows = []
    for account in ids:
        info = _read(store / (account + ".json"), {"loggedIn": account == "default"})
        if info.get("loggedIn"):
            live_email, live_uuid = signed_in_account(directory, account)
            rows.append((account != preferred, info.get("connectedAt") or "", account,
                         live_email or info.get("email"), live_uuid))
    # Two folders signed in to one subscription share one quota, so falling
    # over from one to the other only hits the same limit again.
    seen = set()
    available = []
    for _, _, account, email, uuid in sorted(rows):
        identities = {f"uuid:{uuid}" if uuid else None, f"email:{email.lower()}" if email else None} - {None}
        if not identities:
            identities = {f"id:{account}"}
        if identities & seen:
            continue
        seen |= identities
        if include_resting or (_read(store / (account + ".reset"), 0) or 0) <= time.time() * 1000:
            available.append(account)
    return available


def config_dir(directory, account):
    return directory if account == "default" else directory / ".breadboard" / "accounts" / account


def mark_limited(directory, account, reset_at=None):
    now = time.time() * 1000
    until = reset_at if reset_at and reset_at > now else 0
    # A usage snapshot can identify the weekly reset even when the CLI's error
    # only says "usage limit reached". Use windows that are actually exhausted.
    try:
        cached = _read(config_dir(directory, account) / ".breadboard" / "usage-cache.json") or {}
        report = cached.get("snapshot") or {}
        captured = datetime.fromisoformat(report["captured_at"].replace("Z", "+00:00")).timestamp() * 1000
        for row in report.get("limits", []):
            window = row["limit"]
            if window["used_percent"] >= 100:
                reset = captured + window["resets_in_seconds"] * 1000
                if reset > now:
                    until = max(reset, until)
    except (KeyError, TypeError, ValueError, OSError):
        pass
    store = directory / ".breadboard" / "accounts"
    store.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = store / (str(uuid4()) + ".tmp")
    try:
        temporary.write_text(str(int(until or now + 300_000)), encoding="utf-8")
        temporary.replace(store / (account + ".reset"))
    finally:
        temporary.unlink(missing_ok=True)
