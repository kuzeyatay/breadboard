from __future__ import annotations

"""Unslop integration for the Breadboard Council.

Unslop (https://github.com/asavvin-pixel/unslop) is a Claude *skill* — a body of
writing rules that strip the signs of AI writing from English prose. It is not a
program; "using it" means feeding its rules into the prompt that writes the text
a person will read.

We attach those rules to exactly the two places the council produces the final,
user-facing answer (the compact/direct answer and the chair synthesis), and only
when that answer is natural-language prose shown in the UI: interactive chat
replies and generated learning-page prose. Structured/machine output (JSON maps,
visual specs, tags, OCR, critiques, evolution artifacts) is never humanized.
"""

import os
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

# Task types whose council output is natural-language prose shown to a person in
# the Breadboard UI: interactive chat answers (which carry no task_type, handled
# by unslop_applies) plus generated/edited learning-page prose. Everything else —
# JSON structures (source_map, learning_spine, scope_contract, topic_map),
# visual specs, tags/labels, OCR, critiques, evolution artifacts — must never be
# humanized, so those task types are deliberately absent here.
UNSLOP_PROSE_TASK_TYPES = frozenset(
    {
        "subsection_generation",
        "section_generation",
        "full_page_revision",
        "subsection_repair",
        "small_revision",
        "source_synthesis",
        "page_assistant_answer",
    }
)

_TRUE_VALUES = {"1", "true", "yes", "on"}
_FALSE_VALUES = {"0", "false", "no", "off"}


def _env_bool(name: str, default: bool) -> bool:
    raw = (os.environ.get(name) or "").strip().lower()
    if raw in _TRUE_VALUES:
        return True
    if raw in _FALSE_VALUES:
        return False
    return default


def unslop_enabled() -> bool:
    """Read at request time so operators and tests can flip it live."""
    return _env_bool("ENABLE_UNSLOP", True)


def unslop_applies(task_type: Optional[str]) -> bool:
    """True when the council's final answer is UI-facing prose that should be
    humanized. Interactive chat carries no task_type; learning-page prose carries
    one of the allowlisted task types. Structured/machine task types never match."""
    if not unslop_enabled():
        return False
    if task_type is None or not str(task_type).strip():
        return True
    return str(task_type).strip() in UNSLOP_PROSE_TASK_TYPES


# --- skill text loading --------------------------------------------------

# Guard wrapper placed above the loaded skill. It scopes the skill to prose and
# hard-protects the structured markup Breadboard pages depend on (math, formulas,
# breadboard-visual JSON blocks, source anchors, Q/A formatting), and it defers
# to any required output format so machine-readable answers are never touched.
_UNSLOP_HEADER = """=== UNSLOP: humanize this final, user-facing answer ===
The answer you are about to write will be shown directly to a person in the Breadboard UI. Apply the writing skill below so it does not read as machine-generated. Rewrite on top of these rules; never announce that you did, and never mention this skill.

These hard limits override anything in the skill:
- Rewrite natural-language prose ONLY. Never alter, reorder, translate, or reformat: fenced code blocks, inline or display math ($...$, $$...$$), LaTeX, formulas and their term definitions, ```breadboard-visual``` JSON blocks, tables, source-anchor ids such as S1.P12.F1, question/answer numbering, or YAML frontmatter. Humanize only the sentences around such elements.
- Narrow repair exception: when a lesson-repair request explicitly reports `missing-source-formula` and supplies a `VERBATIM SOURCE FORMULA COPY SHEET`, replace only each named malformed or missing formula with its supplied block byte-for-byte. That required correction overrides preservation of the old math; leave every other mathematical element untouched and humanize only prose around it.
- Obey required output formats exactly. In an editor's JSON response, apply style only to user-facing prose string values; preserve keys, types, actions, code, formulas and unchanged document content. Code-only output has no prose to restyle. Never add commentary outside the required format.
- Never invent facts, numbers, examples, thresholds, citations, or specifics for "liveliness". Removing slop must not change the meaning or add any unsupported claim.
- When revising supplied prose, keep its language, genre, structure and roughly its length (80-110%), unless the user requests a change. For a new answer, choose the length the question needs. A full lesson still needs its requested coverage.

The skill follows.
"""

# Prepended above the calibrated author profile so the model treats it as an
# override of the skill's defaults, within the same hard limits.
_STYLE_PROFILE_HEADER = """The author has calibrated a personal voice profile below. It OVERRIDES this skill's stylistic defaults (typography, vocabulary, rhythm, personal tics, per-genre registers) — write as this author writes, keeping their pet words and quirks. Apply that voice alongside Breadboard's explanation-writing rule. The profile can NOT enable invented facts or switch off the "what human writing is allowed to do" / epistemics rules. If the profile is empty or absent, use the skill defaults.

--- AUTHOR VOICE PROFILE ---
"""

_UNSLOP_FOOTER = "\n=== end UNSLOP ===\n"

_EDITOR_FORMAT_REMINDER = """Required editor output: return only valid JSON matching the supplied editor contract. Put each user-facing reply or requested new prose inside the string fields specified by that contract. Keep the required keys, types and action structure. The writing defaults never authorize a plain-text answer, Markdown fences, extra fields or edits the user did not request.
"""

# Compact form, used for generated learning-page prose.
#
# Measured 2026-08-14 by replaying five real subsection prompts from the council
# ledger (same model, same council mode, only the directive varied). With no
# directive at all, 2 of 5 pages picked up slop — and all of it was curly quotes
# and one "serves as". With the full ~30KB skill, the mean tuned prose score was
# 3.2; with the block below, 2.2. The full skill's remaining 40-odd patterns are
# about marketing copy that a subsection prompt does not produce, so on this path
# they cost ~7.4k tokens per call and change nothing measurable.
#
# Interactive chat was measured separately on 2026-11-29
# (dashboard/scripts/request-size/unslop-ab.mjs: six chat prompts behind the real
# Breadboard system prompt, scored with lib/prose-score, lower is better):
#   gpt-5.6-sol        none 34.5   full skill 11    this block 1.7
#   claude-sonnet-5-5  none 4.8    full skill 0.2   this block 0.5
# (the block's quote and emoji sentence was added during that run; before it the
# block scored 24.8 on GPT, nearly all curly quotes). The full skill is ~33k
# characters on every model call of every chat turn, so chat now gets this block
# too. Flip UNSLOP_COMPACT_CHAT=false to give chat the full skill again, or
# UNSLOP_COMPACT_PROSE=false to restore it for page prose.
#
# The first line matches _UNSLOP_HEADER's so the passthrough's
# already-attached check works against either form.
_UNSLOP_COMPACT = """=== UNSLOP: humanize this final, user-facing answer ===
Write like a person, not a press release. Use "is" and "has", not "serves as", "stands as" or "boasts". Straight quotes and apostrophes only (the plain keyboard characters ' and "), never curly ones, including in contractions such as it's and don't. No emoji and no hashtags unless the request asks for them. No em dashes; use a period, comma, colon or parentheses. Avoid: delve, tapestry, vibrant, crucial, robust, seamless, groundbreaking, pivotal, testament, leverage, empower, realm, intricate, showcase, foster, underscore. No "it's not just X, it's Y". No "it is important to note that". One qualifier per claim. Vary sentence length. End on a concrete fact, not on why the topic matters.

Hard limits, which override the rules above:
- Rewrite natural-language prose ONLY. Never alter fenced code, inline or display math, LaTeX, formulas and their term definitions, ```breadboard-visual``` JSON blocks, tables, source-anchor ids such as S1.P12.F1, question/answer numbering, or YAML frontmatter.
- Narrow repair exception: when a lesson-repair request explicitly reports `missing-source-formula` and supplies a `VERBATIM SOURCE FORMULA COPY SHEET`, replace only each named malformed or missing formula with its supplied block byte-for-byte. That required correction overrides preservation of the old math; leave every other mathematical element untouched and humanize only prose around it.
- Obey the required output format exactly. In editor JSON, style only user-facing prose string values; preserve keys, types, actions, code, formulas and unchanged document content. Never add commentary outside the required format.
- Never invent facts, numbers, examples, thresholds or citations. Removing slop must not change the meaning.
- Keep the request's language, structure and roughly its length.
"""

_BREADBOARD_REPLY_DEFAULTS = """Breadboard reply defaults (within the hard limits above):
Answer the particular question first, using ordinary words and connected sentences. For a focused everyday question, one or two short paragraphs will usually do: explain the main cause or distinction, give a useful example if needed, and stop. Expand for a requested lesson, detailed explanation or complex task. Avoid turning a simple question into a survey of every related concept, mechanism or application. Introduce technical terms only when they help answer this question.
Use a calm, conversational voice; contractions are welcome. Skip canned enthusiasm, praise, repeated offers of help, decorative analogies and a recap of what you just said. Use lists for actual steps or options, rather than bold labels on every thought. A spoken reply follows the supplied voice-conversation length and layout.
When drafting from supplied facts, carry those facts over faithfully. Never invent a cause, technical component, date, time or progress claim to make the wording more specific. Include only the requested message; extra questions or commitments need a basis in the request. Requested tone, format, verbatim quotations and level of detail take precedence over these defaults. Apply these rules while writing, without announcing them.
"""

# A flexible clarity target, informed by ASD-STE100 Issue 9, sections 1, 3 and 6:
# https://www.asd-ste100.org/assets/files/ASD-STE100_ISSUE9.pdf
# Shared by full chat and compact prose prompts, independently of a voice profile.
_BREADBOARD_EXPLANATION_RULE = """Breadboard explanation-writing rule: aim for "70% of the way to ASD-STE100".
When explaining, build from the main idea in a clear order. Use familiar words, concrete verbs and mostly active voice. Keep one main point per sentence and one topic per paragraph. Prefer short sentences, usually 25 words or fewer. Use the same term for the same thing, and explain necessary technical terms on first use.
This is a flexible clarity guide alongside the selected tone, not strict STE compliance or a vocabulary restriction. Allow natural rhythm, contractions and longer sentences when clearer. Preserve the requested depth, reasoning, uncertainty, technical meaning, formulas and examples. Apply it in the user's language to explanatory prose, including prose in editor JSON, within the hard limits and output contracts above. Apply it silently.
"""

# Directives are cached per form (full / compact), keyed by source-file mtimes.
_cached_directives: Dict[bool, str] = {}
_cache_keys: Dict[bool, str] = {}


def reset_directive_cache() -> None:
    """Drop every cached directive form. Tests call this between cases; in
    production the mtime key handles invalidation on its own."""
    _cached_directives.clear()
    _cache_keys.clear()


def compact_prose_enabled() -> bool:
    """Whether allowlisted learning-page prose gets the compact block instead of
    the full skill. Read at request time so it can be flipped live."""
    return _env_bool("UNSLOP_COMPACT_PROSE", True)


def compact_chat_enabled() -> bool:
    """Whether interactive chat gets the compact block instead of the full
    skill. Read at request time so it can be flipped live."""
    return _env_bool("UNSLOP_COMPACT_CHAT", True)


def use_compact(task_type: Optional[str]) -> bool:
    """Compact for interactive chat (which carries no task type) and for
    generated page prose (which carries one), each behind its own switch."""
    if not task_type or not str(task_type).strip():
        return compact_chat_enabled()
    if not compact_prose_enabled():
        return False
    return str(task_type).strip() in UNSLOP_PROSE_TASK_TYPES


def _candidate_skill_dirs() -> List[Path]:
    """Where the cloned unslop repo might live, most specific first."""
    dirs: List[Path] = []
    env_dir = os.environ.get("UNSLOP_SKILL_DIR")
    if env_dir and env_dir.strip():
        dirs.append(Path(env_dir.strip()))
    here = Path(__file__).resolve()
    # .../breadboard/chatmock/chatmock/council/unslop.py — walk up to the repo
    # root (breadboard/) and look for a sibling `unslop/` clone.
    for parent in list(here.parents)[:6]:
        dirs.append(parent / "unslop")
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        dirs.append(Path(meipass) / "unslop")
    dirs.append(Path.cwd() / "unslop")
    return dirs


def skill_dir() -> Optional[Path]:
    """First candidate directory that actually holds the unslop skill."""
    for base in _candidate_skill_dirs():
        try:
            if (base / "SKILL.md").is_file():
                return base
        except Exception:
            continue
    return None


def style_profile_path() -> Optional[Path]:
    """Where the calibrated author profile lives (may not exist yet)."""
    base = skill_dir()
    return (base / "references" / "style-profile.md") if base else None


def _directive_source_paths(base: Path) -> List[Path]:
    paths = [base / "SKILL.md"]
    if _env_bool("UNSLOP_INCLUDE_BLACKLIST", True):
        paths.append(base / "references" / "blacklist.md")
    paths.append(base / "references" / "style-profile.md")
    return paths


def _mtime_key(base: Path) -> str:
    parts = [os.environ.get("UNSLOP_SKILL_DIR", ""), str(base)]
    for path in _directive_source_paths(base):
        try:
            parts.append(f"{path.name}:{path.stat().st_mtime_ns}" if path.exists() else f"{path.name}:-")
        except Exception:
            parts.append(f"{path.name}:?")
    return "|".join(parts)


def _read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8").strip() if path.is_file() else ""
    except Exception:
        return ""


def unslop_directive(compact: bool = False) -> Optional[str]:
    """The guard + unslop rules + calibrated author profile (when one exists).

    `compact=True` swaps the full SKILL.md/blacklist body for the measured
    compact block; the voice profile is still appended either way, so the Voice
    tab keeps working on both paths. Returns None when the unslop repo cannot be
    found, so callers no-op safely instead of failing a user's answer. Cached by
    source-file mtime, so calibrating a new profile takes effect on the next
    answer without a restart.
    """
    base = skill_dir()
    if base is None:
        _cached_directives.clear()
        _cache_keys.clear()
        return None

    key = _mtime_key(base)
    cached = _cached_directives.get(compact)
    if cached is not None and _cache_keys.get(compact) == key:
        return cached

    if compact:
        body = _UNSLOP_COMPACT
    else:
        skill = _read(base / "SKILL.md")
        if not skill:
            _cached_directives.pop(compact, None)
            _cache_keys[compact] = key
            return None
        if _env_bool("UNSLOP_INCLUDE_BLACKLIST", True):
            blacklist = _read(base / "references" / "blacklist.md")
            if blacklist:
                skill = skill + "\n\n" + blacklist
        body = _UNSLOP_HEADER + "\n" + skill

    directive = body + "\n\n" + _BREADBOARD_REPLY_DEFAULTS + "\n\n" + _BREADBOARD_EXPLANATION_RULE
    profile = _read(base / "references" / "style-profile.md")
    if profile:
        directive += "\n\n" + _STYLE_PROFILE_HEADER + profile + "\n--- END AUTHOR VOICE PROFILE ---\n"
    directive += _UNSLOP_FOOTER

    _cached_directives[compact] = directive
    _cache_keys[compact] = key
    return directive


def maybe_unslop_system(system: str, task_type: Optional[str]) -> str:
    """Append the unslop directive to a final-answer system prompt when the task
    produces UI-facing prose and the skill is available; otherwise return `system`
    unchanged."""
    if not unslop_applies(task_type):
        return system
    directive = unslop_directive(compact=use_compact(task_type))
    if not directive:
        return system
    return system + "\n\n" + directive


# --- council-bypassed requests -------------------------------------------

# The council declines any request that carries tools, and Hermes sends its
# Breadboard toolset on every turn — so the Terminal, Garden Chat, and Quartz
# surfaces never reached the code above. Their answers are the most-read prose
# in the product, so the same skill is attached on the passthrough. The marker
# is Breadboard's own assistant identity: it keeps the skill on Breadboard's
# UI turns and off other ChatMock callers.
BREADBOARD_UI_SYSTEM_MARKER = "You are Bread, the Breadboard assistant."
# Agent turns carry the identity wrapper above; direct chat uses chat-core.md.
# Retain both so existing sessions and Agent-off turns share the same defaults.
BREADBOARD_UI_SYSTEM_MARKERS = (
    BREADBOARD_UI_SYSTEM_MARKER,
    "You are Bread, the assistant in Breadboard.",
    "You are Breadboard’s screen-aware voice assistant.",
)

_SYSTEM_ROLES = {"system", "developer"}


def _message_text(content: object) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict) and isinstance(part.get("text"), str):
                parts.append(part["text"])
        return "\n".join(parts)
    return ""


def demands_structured_output(payload: Dict[str, Any]) -> bool:
    """A forced function call or a schema means the answer is machine-read."""
    response_format = payload.get("response_format")
    if isinstance(response_format, dict) and response_format.get("type") != "text":
        return True
    text = payload.get("text")
    output_format = text.get("format") if isinstance(text, dict) else None
    if isinstance(output_format, dict) and output_format.get("type") in ("json_schema", "json_object"):
        return True
    choice = payload.get("tool_choice")
    if isinstance(choice, dict):
        return True
    return isinstance(choice, str) and choice.strip().lower() == "required"


def _payload_task_type(payload: Dict[str, Any]) -> Optional[str]:
    task_type = payload.get("taskType") or payload.get("task_type")
    return task_type if isinstance(task_type, str) else None


def unslop_passthrough_applies(
    text_with_system: str,
    payload: Dict[str, Any],
) -> bool:
    """True when a council-bypassed request is a Breadboard UI prose turn."""
    task_type = _payload_task_type(payload)
    if not unslop_applies(task_type):
        return False
    if demands_structured_output(payload):
        # Editors return conversational prose inside a JSON envelope. Only
        # explicit prose task types opt into styling those string values.
        # Forced tool calls and all machine/unknown task types stay untouched.
        choice = payload.get("tool_choice")
        if (
            task_type not in UNSLOP_PROSE_TASK_TYPES
            or isinstance(choice, dict)
            or (isinstance(choice, str) and choice.strip().lower() == "required")
        ):
            return False
    return any(marker in text_with_system for marker in BREADBOARD_UI_SYSTEM_MARKERS)


def maybe_unslop_messages(
    messages: List[Dict[str, Any]],
    payload: Dict[str, Any],
) -> List[Dict[str, Any]]:
    """Return `messages` with the directive appended to the system message of a
    Breadboard UI turn, or the same list unchanged. Never mutates the input."""
    if not isinstance(messages, list) or not messages:
        return messages
    system_indexes = [
        index
        for index, message in enumerate(messages)
        if isinstance(message, dict) and message.get("role") in _SYSTEM_ROLES
    ]
    if not system_indexes:
        return messages
    joined = "\n".join(
        _message_text(messages[index].get("content")) for index in system_indexes
    )
    if not unslop_passthrough_applies(joined, payload):
        return messages
    if _UNSLOP_HEADER.splitlines()[0] in joined:
        return messages
    directive = unslop_directive(compact=use_compact(_payload_task_type(payload)))
    if not directive:
        return messages
    if demands_structured_output(payload):
        directive += "\n" + _EDITOR_FORMAT_REMINDER

    target = system_indexes[-1]
    existing = messages[target]
    content = _message_text(existing.get("content"))
    updated = list(messages)
    updated[target] = {**existing, "content": content + "\n\n" + directive}
    return updated


def maybe_unslop_instructions(
    instructions: object,
    payload: Dict[str, Any],
) -> object:
    """Attach prose rules to Responses instructions, recognizing identity in
    either instructions or system/developer input messages. History is never
    rewritten and user/tool text cannot opt a request into the writing policy.
    """
    if instructions is not None and not isinstance(instructions, str):
        return instructions
    system_text = [instructions or ""]
    raw_input = payload.get("input")
    if isinstance(raw_input, list):
        system_text.extend(
            _message_text(item.get("content"))
            for item in raw_input
            if isinstance(item, dict)
            and item.get("type", "message") == "message"
            and item.get("role") in _SYSTEM_ROLES
        )
    joined = "\n".join(system_text)
    if not unslop_passthrough_applies(joined, payload):
        return instructions
    if _UNSLOP_HEADER.splitlines()[0] in joined:
        return instructions
    directive = unslop_directive(compact=use_compact(_payload_task_type(payload)))
    if not directive:
        return instructions
    if demands_structured_output(payload):
        directive += "\n" + _EDITOR_FORMAT_REMINDER
    return ((instructions + "\n\n") if instructions else "") + directive
