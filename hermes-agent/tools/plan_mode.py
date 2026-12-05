"""Codex Plan Mode's request_user_input contract over the live clarify bridge."""

import json


def _object(properties):
    return {"type": "object", "properties": properties, "required": list(properties),
            "additionalProperties": False}


def _string(description):
    return {"type": "string", "description": description}


_OPTION = _object({
    "label": _string("User-facing label (1–5 words)."),
    "description": _string("One short sentence explaining the impact or tradeoff."),
})
_QUESTION = _object({
    "id": _string("Stable identifier for mapping answers (snake_case)."),
    "header": _string("Short header label (12 or fewer characters)."),
    "question": _string("Single-sentence prompt shown to the user."),
    "options": {"type": "array", "items": _OPTION, "minItems": 2, "maxItems": 3,
                "description": "Mutually exclusive choices. Put the recommended option first and suffix its label "
                               "with (Recommended). The client supplies free-text entry."},
})
_NAME = "request_user_input"
_TOOL = {"type": "function", "function": {
    "name": _NAME,
    "description": "Request user input for one to three short questions and wait for the response in Plan Mode.",
    "parameters": _object({"questions": {"type": "array", "items": _QUESTION, "minItems": 1, "maxItems": 3}}),
}}


def configure_plan_questions(agent):
    """Expose the function only on a planning turn with a live clarify callback."""
    enabled = agent.tool_access.get(_NAME) is True and callable(getattr(agent, "clarify_callback", None))
    names = getattr(agent, "valid_tool_names", ())
    if enabled and _NAME not in names:
        agent.tools = [*agent.tools, _TOOL]
        agent.valid_tool_names = {*names, _NAME}
    elif not enabled and _NAME in names:
        agent.tools = [tool for tool in agent.tools if tool["function"]["name"] != _NAME]
        agent.valid_tool_names = names - {_NAME}


def _present_questions(questions):
    if not isinstance(questions, list) or not 1 <= len(questions) <= 3:
        raise ValueError("Provide one to three questions.")
    prompts = {}
    for item in questions:
        if not isinstance(item, dict) or not all(isinstance(item.get(k), str) and item[k].strip()
                                                  for k in ("id", "header", "question")):
            raise ValueError("Each question needs an id, header, and question.")
        if item["id"] in prompts:
            raise ValueError("Question IDs must be unique.")
        options = item.get("options")
        if not isinstance(options, list) or not 2 <= len(options) <= 3:
            raise ValueError("Provide two or three options for each question.")
        choices = {}
        for option in options:
            if not isinstance(option, dict) or not all(isinstance(option.get(k), str) and option[k].strip()
                                                        for k in ("label", "description")):
                raise ValueError("Each option needs a label and description.")
            label = option["label"].strip()
            choices[f"{label} — {option['description'].strip()}"] = label
        prompts[item["id"]] = (f"{item['header'].strip()} · {item['question'].strip()}", choices)
    return prompts


def request_user_input(agent, arguments):
    if getattr(agent, "tool_access", {}).get(_NAME) is not True:
        return json.dumps({"error": "request_user_input is available only in Plan Mode."})
    try:
        prompts = _present_questions(arguments.get("questions"))
    except ValueError as exc:
        return json.dumps({"error": str(exc)})
    answers = {}
    for key, (question, choices) in prompts.items():
        if getattr(agent, "_interrupt_requested", False):
            break
        response = (agent.clarify_callback(question, list(choices), wait_for_user=True) or "").strip()
        answers[key] = {"answers": [choices.get(response, response)] if response else []}
    return json.dumps({"answers": answers}, ensure_ascii=False)
