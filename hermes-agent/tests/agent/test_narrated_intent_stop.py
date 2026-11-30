"""Tests for the narrated-intent turn-end stop guard."""

from __future__ import annotations

import pytest

from agent.narrated_intent_stop import (
    build_narrated_intent_nudge,
    looks_like_narrated_intent,
    narrated_intent_nudge_enabled,
)


@pytest.fixture
def clear_env(monkeypatch):
    for var in ("HERMES_INTENT_STOP_NUDGE", "HERMES_INTENT_STOP_MAX_NUDGES"):
        monkeypatch.delenv(var, raising=False)
    return monkeypatch


# The exact reply from the Neuro Comp garden turn on 2026-11-09: one API
# call, no tool calls, finish_reason=stop, rendered as the finished answer.
NEURO_COMP = (
    "I’ll review the available Neuro Comp material and organize a study "
    "sequence, starting with neural computation before moving into circuit "
    "implementation."
)


@pytest.mark.parametrize(
    "text",
    [
        NEURO_COMP,
        "Let me check the garden sources first.",
        "I'll pull the lecture notes and put together the outline now.",
        "I'm going to look through the slides and summarize the key ideas.",
        "Sure. I will start by gathering the relevant pages.",
        "On it — I'll go through each lecture and draft the list.",
        # Live miss on 2026-11-09 13:44: the verb "use" was not in the old list.
        "I’ll use the lecture list to propose a study order and check whether the underlying material is available to ground the outline.",
        "I'll take care of that.",
    ],
)
def test_announcements_are_detected(text):
    assert looks_like_narrated_intent(text) is True


@pytest.mark.parametrize(
    "text",
    [
        "",
        None,
        # A real answer with structure.
        "Here is the outline:\n\n1. Neurons and spikes\n2. Synaptic integration\n3. Rate coding",
        # A question for the user is a legitimate stop.
        "I'll need the course code first — which module is this for?",
        # A sign-off, not an intent to act.
        "I'll be here if you need anything else.",
        "Done. Let me know if you want it expanded.",
        # A refusal / blocker.
        "I can't access that garden; it has no sources yet.",
        # Long prose is a deliverable even without markdown.
        " ".join(["Neural computation studies how networks of neurons encode and transform signals."] * 8),
        # No intent phrasing at all.
        "The outline covers neurons, synapses, plasticity and population coding.",
        # A team or worker was started; the server wakes the chat later.
        "I've started the research team; results will wake this conversation when the workers finish.",
        "The team is running in the background. I'll update you when it completes.",
        "I'll report back once the download job finishes.",
    ],
)
def test_real_answers_questions_and_signoffs_are_not_flagged(text):
    assert looks_like_narrated_intent(text) is False


def test_nudge_fires_then_respects_budget(clear_env):
    first = build_narrated_intent_nudge(final_response=NEURO_COMP, attempts=0)
    assert first and "carry out the work" in first
    second = build_narrated_intent_nudge(final_response=NEURO_COMP, attempts=1)
    assert second and "blocking you" in second
    assert build_narrated_intent_nudge(final_response=NEURO_COMP, attempts=2) is None


def test_nudge_is_silent_for_real_answers(clear_env):
    assert build_narrated_intent_nudge(final_response="Here is the outline:\n\n- A\n- B", attempts=0) is None


def test_env_can_disable(clear_env):
    clear_env.setenv("HERMES_INTENT_STOP_NUDGE", "0")
    assert narrated_intent_nudge_enabled() is False
    assert build_narrated_intent_nudge(final_response=NEURO_COMP, attempts=0) is None


def test_env_can_change_budget(clear_env):
    clear_env.setenv("HERMES_INTENT_STOP_MAX_NUDGES", "1")
    from agent.narrated_intent_stop import max_narrated_intent_nudges

    assert max_narrated_intent_nudges() == 1
    assert build_narrated_intent_nudge(final_response=NEURO_COMP, attempts=1, max_attempts=1) is None


def test_flag_is_registered_as_ephemeral_scaffolding():
    from agent.conversation_compression import _SYNTHETIC_USER_FLAGS
    from agent.turn_finalizer import _VERIFICATION_CONTINUATION_FLAGS
    from run_agent import _EPHEMERAL_SCAFFOLDING_FLAGS

    for flags in (_SYNTHETIC_USER_FLAGS, _VERIFICATION_CONTINUATION_FLAGS, _EPHEMERAL_SCAFFOLDING_FLAGS):
        assert "_narrated_intent_synthetic" in flags


# ── Hand-back detection (Breadboard chat 1211) ─────────────────────────
from agent.narrated_intent_stop import build_handback_nudge, looks_like_handback


@pytest.mark.parametrize("text", [
    "I can’t access Downloads or run the installer from this chat. Open the installer and follow the wizard.",
    "PowerWorld is still not installed. The vendor routes the download through its demo request form. "
    "Complete that form and tell me when the Windows installer is in Downloads so I can continue the setup.",
    "I don't have access to your file system. Please run the script yourself.",
    "Run `pip install numpy` and let me know once it finishes.",
])
def test_handback_detected(text):
    assert looks_like_handback(text)


@pytest.mark.parametrize("text", [
    # Instructions the user asked for, no waiting on them.
    "To install it, open the installer from Downloads and follow the wizard.",
    # Genuine human-only blockers.
    "I can't open the portal without your password. Enter it in the sign-in window and tell me when.",
    "Complete the CAPTCHA on the form and let me know once it's done.",
    # A plain answer.
    "At 12:00 the panels generate 267 kW and the neighbourhood exports 112 kW.",
    "I can't help with that request.",
])
def test_handback_not_detected(text):
    assert not looks_like_handback(text)


def test_handback_nudge_requires_host_tools():
    text = "I can’t access Downloads or run the installer from this chat."
    assert build_handback_nudge(final_response=text, tool_names={"garden_search"}) is None
    assert build_handback_nudge(final_response=text, tool_names={"terminal_execute_command"})
    assert build_handback_nudge(final_response=text, tool_names={"computer_use"}, attempts=1) is None


def test_handback_live_phrasings_2026_11_21():
    # Seen live from gpt-6.1-terra on the chat-1211 replay.
    assert looks_like_handback(
        "Please approve access to your Downloads folder so I can locate and run the PowerWorld installer."
    )
    assert looks_like_handback(
        "I can’t access the installer yet because the Downloads folder hasn’t been approved for this turn."
    )


def _essay(sections: int = 40) -> str:
    """A long structured deliverable whose prose happens to use hand-back words."""
    body = []
    for index in range(sections):
        body.append(f"## Section {index}")
        body.append(
            "The program has to predict your decision from the weather.\n\n"
            "Start with temperature. The rule is to move indoors above 20 degrees, "
            "and it fits both recorded days without any further adjustment at all."
        )
        body.append(
            "The feature z adds no new information about the weather. Once you know "
            "t and h, you know z, so its value is that it makes the pattern linear."
        )
    return "\n\n".join(body)


def test_a_long_deliverable_is_never_a_handback():
    # Live 2026-11-30: a 4,400-word essay matched "Start with temperature." in
    # one section and "Once you know t and h" in another. It was filed as
    # interim narration and the user saw only the follow-up line.
    essay = _essay()
    assert len(essay.split()) > 1000
    assert not looks_like_handback(essay)
    assert build_handback_nudge(final_response=essay, tool_names={"terminal_execute_command"}) is None


def test_step_and_wait_far_apart_in_a_short_answer_are_not_a_handback():
    answer = (
        "Start with temperature. The rule is to move indoors above 20 degrees.\n\n"
        + "\n\n".join(f"Paragraph {i}: " + "the rule still fits the recorded days. " * 6 for i in range(4))
        + "\n\nThe feature adds no information: once you know t and h, you know z."
    )
    assert len(answer.split()) < 400
    assert not looks_like_handback(answer)


def test_a_handback_at_the_end_of_a_longer_reply_is_still_caught():
    reply = (
        "\n\n".join(f"I checked item {i} and it is configured the way the guide describes." for i in range(8))
        + "\n\nThe installer is behind the vendor's request form. Complete that form and "
        "tell me when the installer is in Downloads so I can continue the setup."
    )
    assert looks_like_handback(reply)
