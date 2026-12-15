"""Request and response shapes, validated at the edge.

The only caller is Breadboard's own server over loopback, but the payload is a
whole document written by a language model and forwarded from a browser, so
validation here is a boundary rather than a formality. `extra="forbid"` in
particular: a field this service does not understand is a caller that thinks it
is talking to something else.

Same conventions as `colpali-service` and `cad-service` next door - pydantic,
camelCase aliases on the wire, snake_case in Python.
"""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field

from . import MAX_TEXT_CHARS


class _Model(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")


class CheckRequest(_Model):
    """The agent's rewrite and the original it came from."""

    original: str = Field(min_length=1, max_length=MAX_TEXT_CHARS)
    rewrite: str = Field(min_length=1, max_length=MAX_TEXT_CHARS)


class DetectRequest(_Model):
    texts: list[str] = Field(min_length=1, max_length=20)


class HealthResponse(_Model):
    #: `ok` or `degraded`. The "model" fields describe the AI-text detector,
    #: the only model this service runs since the local rewriter was removed;
    #: a machine that has not downloaded it yet is `ok` with `not_installed`.
    status: str
    #: `not_installed` | `installed_not_loaded` | `loaded`.
    model_state: str = Field(alias="modelState")
    service_version: str = Field(alias="serviceVersion")
    python_version: str = Field(alias="pythonVersion")
    torch_version: str = Field(alias="torchVersion")
    transformers_version: str = Field(alias="transformersVersion")
    cuda_version: str = Field(alias="cudaVersion")
    model_id: str = Field(alias="modelId")
    model_revision: str = Field(alias="modelRevision")
    device: str
    dtype: str
    model_loaded: bool = Field(alias="modelLoaded")
    model_installed: bool = Field(alias="modelInstalled")
    busy: bool
    detail: str = ""
    #: `ready` | `installing` | `not_installed` | `error`.
    detector_state: str = Field(default="not_installed", alias="detectorState")
