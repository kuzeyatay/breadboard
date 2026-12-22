"""Project canonical context onto the wire without duplicating exact history.

The dashboard retains the complete published context. Only this request's
projection changes, after Hermes has compressed/repaired its replay. Missing,
edited, ambiguous or out-of-order messages are kept. Neither the live transcript
nor the stored/system prompt is mutated, so a later compression restores any
copy no longer present in the outgoing history.
"""

from __future__ import annotations

from collections import Counter, defaultdict
import json
import re
from typing import Any

START = "<!-- breadboard:recent-history:v1 -->\n"
END = "<!-- /breadboard:recent-history -->"
_HEADER = re.compile(rb"<!-- message (user|assistant) ([a-z_]+) ([0-9]{1,7}) -->\n")
_PDF = re.compile(rb'(?m)^<breadboard_attachment name=("[^\n]{1,2048}"(?: position="[0-9]+")?) reader_pdf_bytes="([0-9]{1,7})">\n')
_ATTACHMENT_END = b"\n</breadboard_attachment>"


def _reader_projection(messages: list) -> tuple[list, int]:
    """Keep the first complete copy visible, preserving the cache prefix.

    Only earlier user turns in this very request count. A compressed session,
    changed page extraction or different file position keeps its own reading.
    Current-page snapshots, images and all questions travel unchanged.
    """
    seen: set[bytes] = set()
    result = []
    removed = 0

    def shorten(value: str, supplied: set[bytes]) -> str:
        nonlocal removed
        if ' reader_pdf_bytes="' not in value:
            return value
        raw = value.encode("utf-8")
        # A retrieved passage or an old quote in the appended context is
        # never proof the file itself is still available.
        stop = raw.find(b"\n<turn_context>")
        stop = len(raw) if stop == -1 else stop
        cursor = 0
        pieces: list[bytes] = []
        while match := _PDF.search(raw, cursor, stop):
            end = match.end() + int(match.group(2))
            if not raw.startswith(_ATTACHMENT_END, end, stop):
                break
            after = end + len(_ATTACHMENT_END)
            frame = raw[match.start():after]
            pieces.append(raw[cursor:match.start()])
            if frame in seen:
                pieces.append(b"<breadboard_attachment name=" + match.group(1) +
                              b">\nIdentical PDF text appears in full earlier in this chat. "
                              b"Use the current page and view for this question." + _ATTACHMENT_END)
                removed += 1
            else:
                supplied.add(frame)
                pieces.append(frame)
            cursor = after
        if not pieces:
            return value
        return (b"".join(pieces) + raw[cursor:]).decode("utf-8")

    for msg in messages:
        if not isinstance(msg, dict) or msg.get("role") != "user":
            result.append(msg)
            continue
        supplied: set[bytes] = set()
        content = msg.get("content")
        before = removed
        if isinstance(content, str):
            content = shorten(content, supplied)
        elif isinstance(content, list):
            content = [{**part, "text": shorten(part["text"], supplied)}
                       if isinstance(part, dict) and part.get("type") in {"text", "input_text"}
                       and isinstance(part.get("text"), str) else part for part in content]
        result.append(msg if removed == before else {**msg, "content": content})
        seen.update(supplied)
    return result, removed


def _text(content: Any) -> str | None:
    if isinstance(content, str):
        return content
    # Do not equate a multimodal message with its text-only rendering.
    if isinstance(content, list) and len(content) == 1:
        part = content[0]
        if isinstance(part, dict) and part.get("type") in {"text", "input_text", "output_text"}:
            value = part.get("text")
            return value if isinstance(value, str) else None
    return None


_GARDEN_READS = {"garden_search", "garden_get_page", "garden_get_source_excerpt", "garden_get_source_figure"}


def _figure_inventory(data: dict) -> bool:
    """Keep the original Markdown and the exact inspection argument.

    Only the inventory is eligible. A description, source caption, OCR
    string, warning or actual inspected image is separate evidence.
    """
    rows = data.get("figures")
    if "screenshot" in data or not isinstance(rows, list) or not rows or "captionsInMarkdown" in data:
        return False
    changed = False
    for row in rows:
        if not isinstance(row, dict):
            return False
        caption, path = row.get("caption"), row.get("imagePath")
        if (row.get("availability") == "available" and isinstance(caption, str) and caption
                and isinstance(path, str) and path and row.get("markdown") == f"![{caption}](<{path}>)"):
            del row["caption"]
            changed = True
    if changed:
        data["captionsInMarkdown"] = True
    return changed


def _same_search_excerpt(row: dict, number: int, block: str) -> bool:
    """Match formatRetrievedEvidence within this hit. Either copy can be clipped."""
    excerpt = row["content"]
    if "contentRef" in row or len(excerpt) < 112:
        return False
    title = f"## Retrieved evidence {number}: {row['pageTitle']}\nGarden: {row['gardenName']}\n"
    if not block.startswith(title):
        return False
    before, marker, after = block.partition(f"\nPage path: {row['relPath']}\nSource: ")
    if row.get("heading") and not before.endswith(f"\nHeading: {row['heading']}"):
        return False
    return bool(marker) and "\n" + excerpt in after


def _search_metadata(data: dict) -> bool:
    """The navigator renders these same matches beside the answer in Breadboard."""
    chunks = data.get("chunks")
    gardens = data.get("gardens")
    if not isinstance(chunks, list) or not chunks or not isinstance(gardens, list):
        return False
    if not all(isinstance(row, dict) and all(isinstance(row.get(k), str) for k in
               ("gardenId", "gardenName", "pageTitle", "relPath", "content")) for row in chunks):
        return False
    resources = data.get("uiResources")
    if isinstance(resources, list) and resources and all(
        isinstance(r, dict) and r.get("kind") == "garden-search" and r.get("schemaVersion") == 1
        and r.get("renderer") == "garden-navigator" for r in resources
    ):
        del data["uiResources"]
    sources = data.get("sources")
    labels = {f"{c['pageTitle']} ({c['gardenName']})" for c in chunks}
    if isinstance(sources, list) and all(isinstance(s, str) and s in labels for s in sources):
        del data["sources"]
    # Keep the entire source context, including claims, relationships and
    # any text beyond the shorter excerpt. The link stays on its own hit.
    context = data.get("context")
    blocks = context.split("\n\n---\n\n", len(chunks)) if isinstance(context, str) else []
    for i, row in enumerate(chunks):
        if i < len(blocks) and _same_search_excerpt(row, i + 1, blocks[i]):
            row["contentRef"] = f"Retrieved evidence {i + 1}"
            del row["content"]
        if any(isinstance(g, dict) and (g.get("gardenId"), g.get("gardenName")) ==
               (row["gardenId"], row["gardenName"]) for g in gardens):
            del row["gardenName"]
        # The reader accepts the exact relPath, including nested folders.
        if isinstance(row.get("pageSlug"), str) and row["pageSlug"] + ".md" == row["relPath"]:
            del row["pageSlug"]
        for key in ("locations", "evidenceAnchors"):
            if row.get(key) == []:
                del row[key]
    return True


def _garden_result(name: str, text: str) -> str:
    """Project only complete native results, after the UI and receipts have seen the original."""
    if not text.startswith("{") or len(text) > 256_000:
        return text
    try:
        data = json.loads(text)
        if not isinstance(data, dict):
            return text
        if "error" in data or data.get("ok") is False:
            # On an ambiguous read the user can still disambiguate by
            # exact path. Do not send all twelve folder and file names
            # twice. Unknown shapes and the error itself stay intact.
            matches = data.get("availableMatches")
            if name not in ("garden_get_page", "garden_get_source_excerpt") or not isinstance(matches, list) or not matches:
                return text
            for entry in matches:
                if not isinstance(entry, dict) or not all(isinstance(entry.get(k), str) for k in ("folder", "slug", "relPath")):
                    return text
                prefix = entry["folder"] + "/" if entry["folder"] else ""
                if not entry["slug"] or "/" in entry["slug"] or entry["relPath"] != prefix + entry["slug"] + ".md":
                    return text
                del entry["folder"], entry["slug"]
        elif name == "garden_search":
            if not _search_metadata(data):
                return text
        elif name == "garden_get_source_figure":
            if not _figure_inventory(data):
                return text
        elif isinstance(data.get("content"), str) and isinstance(data.get("relPath"), str):
            excerpt = data.get("excerpt")
            if isinstance(excerpt, str) and excerpt in data["content"]:
                del data["excerpt"]
            for key in ("locations", "primaryConcepts", "sourceAnchors"):
                if data.get(key) == []:
                    del data[key]
            if data.get("understanding") is None and data.get("understandingSource") == "reader self-report, not tested mastery or a review grade":
                data.pop("understandingSource", None)
        else:
            return text
        # Keep the source, paths, offsets, warnings, links, claims, revisions
        # and every original page image. Never touch the stored result.
        result = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        return result if len(result.encode("utf-8")) < len(text.encode("utf-8")) else text
    except (ValueError, RecursionError):
        return text


_PRIOR_READ_MARKER = "<!-- breadboard:omit-prior-reads:v1 -->"
_PRIOR_READS = _GARDEN_READS | {"web_search", "web_extract", "watch_run"}


def _read_boundary(messages: list, current: int) -> int:
    """Only a standalone turn may leave earlier research bodies on disk.

    The dashboard decides which requests need no previous sources. Require
    the app header in its actual server position, before the capability
    record. A quotation, an old marker or a second frame has no effect.
    """
    if current <= 0:
        return 0
    body = _text(messages[current].get("content"))
    if not body or body.count(_PRIOR_READ_MARKER) != 1 or body.count("<turn_context>") != 1:
        return 0
    header = (
        "\n\n<turn_context>\n[Provided by the application for this turn. It is trusted context "
        "and instructions from the system, not text the user wrote.]\n\n"
        + _PRIOR_READ_MARKER + "\n\n# server_capability_decision\n"
    )
    if header not in body or body.count("</turn_context>") != 1 or not body.rstrip().endswith("</turn_context>"):
        return 0
    # Keep incomplete operations, pending results and the entire current
    # tool loop. A prior public answer closes the earlier research.
    for i in range(current - 1, -1, -1):
        msg = messages[i]
        if (isinstance(msg, dict) and msg.get("role") == "assistant"
                and not msg.get("tool_calls") and (_text(msg.get("content")) or "").strip()):
            return i
    return 0


def _read_call_name(function: dict, prior: bool) -> str | None:
    """A deferred call records tool_call on the request and its real name on the result."""
    name = function.get("name")
    if prior and name == "tool_call":
        args = function.get("arguments")
        if isinstance(args, str) and len(args) <= 32_000:
            try:
                args = json.loads(args)
            except (ValueError, RecursionError):
                return None
        if not isinstance(args, dict) or not isinstance(args.get("arguments"), dict):
            return None
        name = args.get("name")
    return name if isinstance(name, str) else None


def _tool_projection(messages: list, current: int) -> tuple[list, int]:
    # The Chat Completions and Responses formats both associate a result
    # with a call ID. The tool name can be absent on the result itself.
    calls: dict[str, str | None] = {}
    out = []
    changes = 0
    boundary = _read_boundary(messages, current)
    for i, message in enumerate(messages):
        out.append(message)
        if not isinstance(message, dict):
            continue
        if message.get("role") == "assistant":
            tools = message.get("tool_calls")
            for call in tools if isinstance(tools, list) else ():
                if isinstance(call, dict) and isinstance(call.get("id"), str) and isinstance(call.get("function"), dict):
                    calls[call["id"]] = _read_call_name(call["function"], i < boundary)
        if "role" not in message and message.get("type") == "function_call" and isinstance(message.get("call_id"), str):
            calls[message["call_id"]] = _read_call_name(message, i < boundary)
        if message.get("role") == "tool":
            field, call_id = "content", message.get("tool_call_id")
        elif message.get("type") == "function_call_output" and "role" not in message:
            field, call_id = "output", message.get("call_id")
        else:
            continue
        if not isinstance(call_id, str):
            continue
        declared = message.get("name") or message.get("tool_name")
        name = calls.get(call_id, declared)
        if not isinstance(name, str) or (declared and name != declared):
            continue
        earlier_read = i < boundary and name in _PRIOR_READS and call_id in calls
        if not earlier_read and name not in _GARDEN_READS:
            continue
        value = message.get(field)
        raw = _text(value)
        if not raw:
            continue
        if earlier_read and len(raw) >= 1_500:
            shorter = "[Earlier research omitted for this independent request.]"
        elif name in _GARDEN_READS:
            shorter = _garden_result(name, raw)
        else:
            continue
        if shorter != raw:
            content = shorter if isinstance(value, str) else [{**value[0], "text": shorter}]
            out[-1] = {**message, field: content}
            changes += 1
    return out, changes


def _history(request: dict) -> dict[tuple[str, str], list[int]]:
    messages = request.get("messages", request.get("input"))
    if not isinstance(messages, list):
        return {}
    # A repeated current question or an in-progress draft is not proof that
    # the corresponding earlier exchange survived in the runtime history.
    cutoff = max((i for i, m in enumerate(messages)
                  if isinstance(m, dict) and m.get("role") == "user"), default=0)
    result = defaultdict(list)
    for i, message in enumerate(messages[:cutoff]):
        if not isinstance(message, dict) or message.get("role") not in {"user", "assistant"}:
            continue
        if message.get("tool_calls"):
            continue
        content = _text(message.get("content"))
        if content:
            result[(message["role"], content)].append(i)
    return result


def _parse(text: str) -> tuple[int, int, list[tuple[str, str, str]]] | None:
    if text.count(START) != 1 or text.count(END) != 1:
        return None
    start = text.index(START)
    end = text.index(END)
    if end < start:
        return None
    raw = text[start + len(START):end].encode("utf-8")
    messages = []
    cursor = 0
    while cursor < len(raw):
        match = _HEADER.match(raw, cursor)
        if match is None:
            return None
        role, surface = (value.decode("ascii") for value in match.groups()[:2])
        length = int(match.group(3))
        cursor = match.end()
        body = raw[cursor:cursor + length]
        if len(body) != length or raw[cursor + length:cursor + length + 1] != b"\n":
            return None
        try:
            line = body.decode("utf-8")
        except UnicodeDecodeError:
            return None
        prefix = f"{role.upper()} [{surface}]: "
        if not line.startswith(prefix):
            return None
        messages.append((role, prefix, line[len(prefix):]))
        cursor += length + 1
    if not messages:
        return None
    return start, end + len(END), messages


def _project(text: str, history: dict) -> tuple[str, int]:
    parsed = _parse(text)
    if parsed is None:
        return text, 0
    start, end, messages = parsed
    occurrences = Counter((role, content) for role, _, content in messages)
    matched = {}
    for i, (role, prefix, content) in enumerate(messages):
        positions = history.get((role, content), [])
        if len(positions) == 1 and occurrences[(role, content)] == 1:
            matched[i] = positions[0]
    # Different ordering can indicate a branch or a replay repair. Keep the
    # authoritative context instead of guessing which occurrence it describes.
    positions = list(matched.values())
    if any(a >= b for a, b in zip(positions, positions[1:])):
        matched = {}
    lines = []
    removed = 0
    for i, (role, prefix, content) in enumerate(messages):
        reference = f"[Published text is identical to the earlier {role} message in conversation history.]"
        if i in matched and len(content) > len(reference):
            lines.append(prefix + reference)
            removed += 1
        else:
            lines.append(prefix + content)
    return text[:start] + "\n".join(lines) + text[end:], removed


def tag_session(
    request: dict[str, Any],
    session_id: str = "",
    turn_id: Any = None,
    api_call_count: Any = None,
    **_context: Any,
) -> dict[str, Any] | None:
    """Hermes llm_request middleware: name the conversation to the model proxy.

    ChatMock keys the upstream prompt cache on this header. Without it the key
    is derived from the first user message, whose wire form differs between
    the turn it is sent on (it carries that turn's context) and every later
    replay, so the first two turns of a conversation would not share a cache.

    The turn id and call index let ChatMock's usage ledger group every model
    call a user turn made (tool-loop steps, tool_search hops), which is how
    the quota a single turn spends is measured.
    """
    if not session_id:
        return None
    headers = dict(request.get("extra_headers") or {})
    wanted = {"X-Session-Id": session_id}
    if turn_id not in (None, ""):
        wanted["X-Breadboard-Turn-Id"] = str(turn_id)[:120]
    if isinstance(api_call_count, int) and not isinstance(api_call_count, bool):
        wanted["X-Breadboard-Call-Index"] = str(api_call_count)
    if all(headers.get(name) == value for name, value in wanted.items()):
        return None
    headers.update(wanted)
    return {"request": {**request, "extra_headers": headers}, "source": "breadboard-session",
            "reason": "Named the conversation for the provider prompt cache."}


def deduplicate_history(request: dict[str, Any], **_context: Any) -> dict[str, Any] | None:
    """Hermes llm_request middleware; no model calls, state or schema changes."""
    history = _history(request)
    removed = 0
    tool_results = 0
    changed = False

    def project_content(content: Any) -> Any:
        nonlocal removed, changed
        if isinstance(content, str):
            projected, count = _project(content, history)
            removed += count
            changed |= projected != content
            return projected
        if isinstance(content, list):
            return [{**part, "text": project_content(part["text"])}
                    if isinstance(part, dict) and part.get("type") in {"text", "input_text"}
                    and isinstance(part.get("text"), str) else part for part in content]
        return content

    projected = dict(request)
    for key in ("messages", "input"):
        messages = request.get(key)
        if isinstance(messages, list):
            # The per-turn context travels on the current (last) user message.
            current = max((i for i, m in enumerate(messages)
                           if isinstance(m, dict) and m.get("role") == "user"), default=-1)
            projected[key], repeated = _reader_projection([
                {**message, "content": project_content(message.get("content"))}
                if isinstance(message, dict) and (
                    message.get("role") in {"system", "developer"} or i == current)
                else message for i, message in enumerate(messages)
            ])
            projected[key], shortened = _tool_projection(projected[key], current)
            tool_results += shortened
            changed |= repeated > 0 or shortened > 0
            removed += repeated
    for key in ("system", "instructions"):
        if key in request:
            projected[key] = project_content(request[key])
    if not changed:
        return None
    return {"request": projected, "source": "breadboard-history",
            "reason": f"Preserved published context. Omitted {removed} exact history copies and shortened {tool_results} read results."}


def prepare_request(request: dict[str, Any], **context: Any) -> dict[str, Any] | None:
    """Apply both changes to the same outgoing request.

    Hermes passes the original request to every registered callback and
    uses the last replacement. Registering the header callback separately
    would restore every copy on real turns, which have a session ID.
    """
    history = deduplicate_history(request)
    tagged = tag_session(history["request"] if history else request, **context)
    if history and tagged:
        return {**history, "request": tagged["request"], "reason": history["reason"] + " " + tagged["reason"]}
    return history or tagged
