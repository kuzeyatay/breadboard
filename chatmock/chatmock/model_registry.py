from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable


DEFAULT_MODEL = "gpt-5.6-sol"
LUNA_RESERVE_MODEL = "gpt-5.6-luna-reserve"
ALL_REASONING_EFFORTS = ("none", "minimal", "low", "medium", "high", "xhigh", "max")
DEFAULT_REASONING_EFFORTS = frozenset(("none", "minimal", "low", "medium", "high", "xhigh"))


@dataclass(frozen=True)
class ModelSpec:
    public_id: str
    upstream_id: str
    aliases: tuple[str, ...]
    allowed_efforts: frozenset[str]
    variant_efforts: tuple[str, ...]
    uses_codex_instructions: bool = False


_MODEL_SPECS = (
    ModelSpec(
        public_id="gpt-6.3-astra",
        upstream_id="gpt-6.3-astra",
        aliases=("gpt6.3-astra", "gpt-6.3-astra-latest"),
        allowed_efforts=frozenset(("low", "medium", "high", "xhigh", "max")),
        variant_efforts=("max", "xhigh", "high", "medium", "low"),
    ),
    ModelSpec(
        public_id="gpt-6.2-astra",
        upstream_id="gpt-6.2-astra",
        aliases=("gpt6.2-astra", "gpt-6.2-astra-latest"),
        allowed_efforts=frozenset(("low", "medium", "high", "xhigh", "max")),
        variant_efforts=("max", "xhigh", "high", "medium", "low"),
    ),
    ModelSpec(
        public_id="gpt-6.2-sol",
        upstream_id="gpt-6.2-sol",
        aliases=("gpt6.2-sol", "gpt-6.2", "gpt6.2", "gpt-6.2-latest", "gpt-6.2-sol-latest"),
        allowed_efforts=frozenset(("low", "medium", "high", "xhigh", "max")),
        variant_efforts=("max", "xhigh", "high", "medium", "low"),
    ),
    ModelSpec(
        public_id="gpt-6.1-sol",
        upstream_id="gpt-6.1-sol",
        aliases=("gpt6.1-sol", "gpt-6.1", "gpt6.1", "gpt-6.1-latest", "gpt-6.1-sol-latest"),
        allowed_efforts=frozenset(("low", "medium", "high", "xhigh", "max")),
        variant_efforts=("max", "xhigh", "high", "medium", "low"),
    ),
    ModelSpec(
        public_id="gpt-6.1-terra",
        upstream_id="gpt-6.1-terra",
        aliases=("gpt6.1-terra", "gpt-6.1-terra-latest"),
        allowed_efforts=frozenset(("none", "low", "medium", "high", "xhigh", "max")),
        variant_efforts=("max", "xhigh", "high", "medium", "low", "none"),
    ),
    ModelSpec(
        public_id="gpt-6-astra",
        upstream_id="gpt-6-astra",
        aliases=("gpt6-astra", "gpt-6-astra-latest"),
        allowed_efforts=frozenset(("low", "medium", "high", "xhigh", "max")),
        variant_efforts=("max", "xhigh", "high", "medium", "low"),
    ),
    # GPT-6 Sol and Luna shipped 2026-09-22 alongside Astra: Sol the balanced
    # agentic-coding model, Luna the lightweight low-cost one. Both take the
    # same effort range as the 5.6 pair they succeed.
    ModelSpec(
        public_id="gpt-6-sol",
        upstream_id="gpt-6-sol",
        aliases=("gpt6-sol", "gpt-6", "gpt6", "gpt-6-latest", "gpt-6-sol-latest"),
        allowed_efforts=frozenset(("none", "low", "medium", "high", "xhigh", "max")),
        variant_efforts=("max", "xhigh", "high", "medium", "low", "none"),
    ),
    ModelSpec(
        public_id="gpt-6-luna",
        upstream_id="gpt-6-luna",
        aliases=("gpt6-luna", "gpt-6-luna-latest"),
        allowed_efforts=frozenset(("none", "low", "medium", "high", "xhigh", "max")),
        variant_efforts=("max", "xhigh", "high", "medium", "low", "none"),
    ),
    ModelSpec(
        public_id="gpt-5.6-sol",
        upstream_id="gpt-5.6-sol",
        aliases=("gpt-5.6", "gpt5.6", "gpt5.6-sol", "gpt-5.6-latest", "gpt-5.6-sol-latest"),
        allowed_efforts=frozenset(("none", "low", "medium", "high", "xhigh", "max")),
        variant_efforts=("max", "xhigh", "high", "medium", "low", "none"),
    ),
    ModelSpec(
        public_id="gpt-5.6-terra",
        upstream_id="gpt-5.6-terra",
        aliases=("gpt5.6-terra", "gpt-5.6-terra-latest"),
        allowed_efforts=frozenset(("none", "low", "medium", "high", "xhigh", "max")),
        variant_efforts=("max", "xhigh", "high", "medium", "low", "none"),
    ),
    ModelSpec(
        public_id="gpt-5.6-luna",
        upstream_id="gpt-5.6-luna",
        aliases=("gpt5.6-luna", "gpt-5.6-luna-latest"),
        allowed_efforts=frozenset(("none", "low", "medium", "high", "xhigh", "max")),
        variant_efforts=("max", "xhigh", "high", "medium", "low", "none"),
    ),
    # Luna Reserve is exposed by the ChatGPT/Codex backend under its own
    # service slug. Keep a friendlier public id so the picker can distinguish
    # the reserve pool from ordinary Luna, while sending the backend's actual
    # reserve route.
    ModelSpec(
        public_id=LUNA_RESERVE_MODEL,
        upstream_id="gpt-reserve",
        aliases=("gpt5.6-luna-reserve", "gpt-5.6-luna-reserve-latest"),
        allowed_efforts=frozenset(("none", "low", "medium", "high", "xhigh", "max")),
        variant_efforts=("max", "xhigh", "high", "medium", "low", "none"),
    ),
    ModelSpec(
        public_id="gpt-5",
        upstream_id="gpt-5",
        aliases=("gpt5", "gpt-5-latest"),
        allowed_efforts=DEFAULT_REASONING_EFFORTS,
        variant_efforts=("high", "medium", "low", "minimal"),
    ),
    ModelSpec(
        public_id="gpt-5.1",
        upstream_id="gpt-5.1",
        aliases=(),
        allowed_efforts=frozenset(("low", "medium", "high")),
        variant_efforts=("high", "medium", "low"),
    ),
    ModelSpec(
        public_id="gpt-5.2",
        upstream_id="gpt-5.2",
        aliases=("gpt5.2", "gpt-5.2-latest"),
        allowed_efforts=frozenset(("low", "medium", "high", "xhigh")),
        variant_efforts=("xhigh", "high", "medium", "low"),
    ),
    ModelSpec(
        public_id="gpt-5.4",
        upstream_id="gpt-5.4",
        aliases=("gpt5.4", "gpt-5.4-latest"),
        allowed_efforts=frozenset(("none", "low", "medium", "high", "xhigh")),
        variant_efforts=("xhigh", "high", "medium", "low", "none"),
    ),
    ModelSpec(
        public_id="gpt-5.5",
        upstream_id="gpt-5.5",
        aliases=("gpt5.5", "gpt-5.5-latest"),
        allowed_efforts=frozenset(("none", "low", "medium", "high", "xhigh")),
        variant_efforts=("xhigh", "high", "medium", "low", "none"),
    ),
    ModelSpec(
        public_id="gpt-5.4-mini",
        upstream_id="gpt-5.4-mini",
        aliases=("gpt5.4-mini", "gpt-5.4-mini-latest"),
        allowed_efforts=frozenset(("low", "medium", "high", "xhigh")),
        variant_efforts=("xhigh", "high", "medium", "low"),
    ),
    ModelSpec(
        public_id="gpt-5.3-codex",
        upstream_id="gpt-5.3-codex",
        aliases=("gpt5.3-codex", "gpt-5.3-codex-latest"),
        allowed_efforts=frozenset(("low", "medium", "high", "xhigh")),
        variant_efforts=("xhigh", "high", "medium", "low"),
        uses_codex_instructions=True,
    ),
    ModelSpec(
        public_id="gpt-5.3-codex-spark",
        upstream_id="gpt-5.3-codex-spark",
        aliases=("gpt5.3-codex-spark", "gpt-5.3-codex-spark-latest"),
        allowed_efforts=frozenset(("low", "medium", "high", "xhigh")),
        variant_efforts=("xhigh", "high", "medium", "low"),
        uses_codex_instructions=True,
    ),
    ModelSpec(
        public_id="gpt-5-codex",
        upstream_id="gpt-5-codex",
        aliases=("gpt5-codex", "gpt-5-codex-latest"),
        allowed_efforts=DEFAULT_REASONING_EFFORTS,
        variant_efforts=("high", "medium", "low"),
        uses_codex_instructions=True,
    ),
    ModelSpec(
        public_id="gpt-5.2-codex",
        upstream_id="gpt-5.2-codex",
        aliases=("gpt5.2-codex", "gpt-5.2-codex-latest"),
        allowed_efforts=frozenset(("low", "medium", "high", "xhigh")),
        variant_efforts=("xhigh", "high", "medium", "low"),
        uses_codex_instructions=True,
    ),
    ModelSpec(
        public_id="gpt-5.1-codex",
        upstream_id="gpt-5.1-codex",
        aliases=(),
        allowed_efforts=frozenset(("low", "medium", "high")),
        variant_efforts=("high", "medium", "low"),
        uses_codex_instructions=True,
    ),
    ModelSpec(
        public_id="gpt-5.1-codex-max",
        upstream_id="gpt-5.1-codex-max",
        aliases=(),
        allowed_efforts=frozenset(("low", "medium", "high", "xhigh")),
        variant_efforts=("xhigh", "high", "medium", "low"),
        uses_codex_instructions=True,
    ),
    ModelSpec(
        public_id="gpt-5.1-codex-mini",
        upstream_id="gpt-5.1-codex-mini",
        aliases=(),
        allowed_efforts=frozenset(("low", "medium", "high")),
        variant_efforts=(),
        uses_codex_instructions=True,
    ),
    ModelSpec(
        public_id="codex-mini",
        upstream_id="codex-mini-latest",
        aliases=("codex", "codex-mini-latest"),
        allowed_efforts=DEFAULT_REASONING_EFFORTS,
        variant_efforts=(),
        uses_codex_instructions=True,
    ),
)

_SPECS_BY_UPSTREAM = {spec.upstream_id: spec for spec in _MODEL_SPECS}
_ALIASES = {}
for _spec in _MODEL_SPECS:
    _ALIASES[_spec.public_id] = _spec.upstream_id
    for _alias in _spec.aliases:
        _ALIASES[_alias] = _spec.upstream_id


def _model_specs(*, refresh: bool = False) -> dict[str, ModelSpec]:
    from .chatgpt_models import discovered_models

    specs = dict(_SPECS_BY_UPSTREAM)
    for row in discovered_models(refresh=refresh):
        upstream = row["id"]
        previous = specs.get(upstream)
        efforts = frozenset(e for e in row["reasoning_efforts"] if e in ALL_REASONING_EFFORTS)
        specs[upstream] = ModelSpec(
            public_id=previous.public_id if previous else upstream,
            upstream_id=upstream,
            aliases=previous.aliases if previous else (),
            allowed_efforts=efforts,
            variant_efforts=tuple(e for e in reversed(ALL_REASONING_EFFORTS) if e in efforts),
            uses_codex_instructions=previous.uses_codex_instructions if previous else "codex" in upstream,
        )
    return specs


def _strip_model_name(model: str | None) -> tuple[str, str | None]:
    if not isinstance(model, str):
        return "", None
    value = model.strip().lower()
    if not value:
        return "", None
    specs = _model_specs()
    # A catalog id ending in an effort-like word is still an exact model id.
    if _ALIASES.get(value, value) in specs:
        return value, None
    if ":" in value:
        base, maybe_effort = value.rsplit(":", 1)
        spec = specs.get(_ALIASES.get(base, base))
        if maybe_effort in DEFAULT_REASONING_EFFORTS or (
            maybe_effort == "max" and spec is not None and "max" in spec.allowed_efforts
        ):
            return base, maybe_effort
    for separator in ("-", "_"):
        for effort in ALL_REASONING_EFFORTS:
            suffix = f"{separator}{effort}"
            if value.endswith(suffix):
                base = value[: -len(suffix)]
                spec = specs.get(_ALIASES.get(base, base))
                if effort in DEFAULT_REASONING_EFFORTS or (
                    effort == "max" and spec is not None and "max" in spec.allowed_efforts
                ):
                    return base, effort
    return value, None


def model_spec_for_name(model: str | None) -> ModelSpec | None:
    base, _ = _strip_model_name(model)
    return _model_specs().get(_ALIASES.get(base, base))


def normalize_model_name(model: str | None, debug_model: str | None = None) -> str:
    if isinstance(debug_model, str) and debug_model.strip():
        return debug_model.strip()
    spec = model_spec_for_name(model)
    if spec is not None:
        return spec.upstream_id
    base, _ = _strip_model_name(model)
    return base or DEFAULT_MODEL


def uses_codex_instructions(model: str | None) -> bool:
    spec = model_spec_for_name(model)
    if spec is not None:
        return spec.uses_codex_instructions
    return "codex" in ((model or "").strip().lower())


def allowed_efforts_for_model(model: str | None) -> frozenset[str]:
    spec = model_spec_for_name(model)
    if spec is not None:
        return spec.allowed_efforts
    return DEFAULT_REASONING_EFFORTS


def extract_reasoning_from_model_name(model: str | None) -> dict[str, str] | None:
    _, effort = _strip_model_name(model)
    if not effort:
        return None
    return {"effort": effort}


def list_public_models(expose_reasoning_models: bool = False) -> list[str]:
    model_ids: list[str] = []
    for spec in _model_specs(refresh=True).values():
        model_ids.append(spec.public_id)
        if expose_reasoning_models:
            model_ids.extend(f"{spec.public_id}-{effort}" for effort in spec.variant_efforts)
    return model_ids


def iter_public_models() -> Iterable[ModelSpec]:
    return _model_specs().values()
