from __future__ import annotations

"""Embeddings for ChatMock: a local model by default, any provider on request.

ChatMock started as a chat gateway, so every Breadboard subsystem that wanted
vectors — semantic retrieval, GBrain, Deep Tutor's knowledge bases — had to
either carry its own embedding client or go without. This module makes vectors
part of the same gateway the chat surfaces already point at.

Two backends, chosen by the model id:

* ``local/<name>`` (and the bare aliases) runs in this process through
  fastembed — ONNX Runtime on the CPU, no key, no network after the first
  model download. This is the default because it is the only backend that
  works on a machine with no paid provider configured, which is the machine
  Breadboard is usually on.
* ``<provider>/<model>`` posts to that provider's own ``/embeddings``,
  reusing the credentials already stored for chat. Same prefix grammar as
  chat completions, so ``openai/text-embedding-3-small`` needs no new config.

fastembed is an optional extra (`pip install -e '.[embeddings]'`): it drags in
ONNX Runtime and tokenizers, which is a lot of megabytes for an install that
only wants chat. Absence is reported as a 503 naming the install command
rather than a stack trace.
"""

from copy import copy
import gc
import math
import os
import threading
import time
from typing import Any, Dict, List, Tuple

import requests

from .providers import store
from .providers.openai_compatible import build_headers
from .providers.registry import resolve_model
from .providers.catalog import KIND_ANTHROPIC, KIND_CHATGPT_OAUTH
from .utils import get_home_dir

LOCAL_PROVIDER_ID = "local"

#: Local models, by public id. Each entry is (fastembed id, dimension).
#:
#: Deliberately short. These are the sizes worth having on a laptop: a small
#: English model that indexes a Garden in seconds, a larger English one when
#: quality matters more than time, and a multilingual model because notes are
#: not always in English.
LOCAL_MODELS: Dict[str, Tuple[str, int]] = {
    "bge-small-en-v1.5": ("BAAI/bge-small-en-v1.5", 384),
    "bge-base-en-v1.5": ("BAAI/bge-base-en-v1.5", 768),
    "multilingual-e5-small": ("intfloat/multilingual-e5-small", 384),
}

DEFAULT_LOCAL_MODEL = "bge-small-en-v1.5"

INSTALL_HINT = (
    "Local embeddings need the `embeddings` extra: "
    "pip install -e '.[embeddings]' (or: uv pip install fastembed) in the chatmock checkout."
)

# One loaded model per id, shared across requests. Loading is seconds and tens
# of megabytes of resident memory, so it must not happen per call.
_local_models: Dict[str, Any] = {}
_local_lock = threading.Lock()

# A loaded model holds ~400 MB of RAM (and more of ChatMock's commit limit).
# Breadboard embeds in bursts — a chat's background backfill, a Garden index —
# so an idle model is let go and reloaded (a second or two) on the next use.
def _idle_seconds() -> float:
    try:
        seconds = float(os.getenv("CHATMOCK_EMBEDDING_IDLE_SECONDS") or 600)
    except ValueError:
        return 600.0
    return seconds if math.isfinite(seconds) else 600.0


IDLE_UNLOAD_SECONDS = _idle_seconds()
_independent_expiry = os.getenv("BREADBOARD_CHATMOCK_IDLE_MODELS") == "1"
_model_users: Dict[str, int] = {}
_last_used: Dict[str, float] = {}
_reaper: threading.Thread | None = None


def _retire_idle(now: float, *, immediately: bool = False) -> tuple[list[Any], float | None]:
    """Caller holds _local_lock. Never retire an engine with an open iterator."""
    retired = []
    delay = None
    for name in list(_local_models):
        if _model_users.get(name) or (not _independent_expiry and _model_users):
            continue
        remaining = _last_used.get(name, now) + IDLE_UNLOAD_SECONDS - now
        if immediately or remaining <= 0:
            retired.append(_local_models.pop(name))
            _last_used.pop(name, None)
        else:
            delay = remaining if delay is None else min(delay, remaining)
    return retired, delay


def _reap_idle_models() -> None:
    global _reaper
    while True:
        with _local_lock:
            retired, delay = _retire_idle(time.monotonic())
            if delay is None:
                # Final release starts the next worker. Do not retain a polling
                # thread for the rest of the session after the last eviction.
                _reaper = None
        if retired:
            retired.clear()
            gc.collect()
        if delay is None:
            return
        time.sleep(min(delay, 86400.0))


def _release_local(name: str) -> None:
    global _reaper
    retired = []
    with _local_lock:
        _model_users[name] -= 1
        if not _model_users[name]:
            del _model_users[name]
        now = time.monotonic()
        if _independent_expiry:
            if name in _local_models:
                _last_used[name] = now
        else:
            # Preserve the shared idle window in the default configuration.
            _last_used.update(dict.fromkeys(_local_models, now))
        if _local_models and _reaper is None and IDLE_UNLOAD_SECONDS > 0:
            try:
                reaper = threading.Thread(target=_reap_idle_models, name="embedding-idle-unload", daemon=True)
                reaper.start()
                _reaper = reaper
            except (RuntimeError, OSError, MemoryError):
                # The model can be the largest allocation in the gateway.
                # If the OS cannot start an idle timer, release unused models
                # now. Preserve active iterators and the caller's result.
                retired, _ = _retire_idle(now, immediately=True)
    # Native finalizers can wait for inference threads. Drop references only
    # after releasing the lock needed by other requests.
    retired.clear()


class EmbeddingError(RuntimeError):
    """A failure with an HTTP status the route can report verbatim."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def normalize_input(value: Any) -> List[str]:
    """Accept every shape the OpenAI embeddings API does.

    A single string, a list of strings, or a list of token-id lists. Token ids
    are refused rather than guessed at: we have no tokenizer to invert them
    with, and returning vectors for the wrong text would be worse than an
    error.
    """
    if isinstance(value, str):
        texts = [value]
    elif isinstance(value, list):
        if any(isinstance(item, (list, int)) for item in value):
            raise EmbeddingError(
                400, "Pre-tokenized input is not supported; send the text itself."
            )
        texts = [str(item) for item in value]
    else:
        raise EmbeddingError(400, "`input` must be a string or an array of strings.")

    if not texts:
        raise EmbeddingError(400, "`input` must not be empty.")
    if len(texts) > 512:
        raise EmbeddingError(400, "`input` is limited to 512 items per request.")
    # An empty string has no meaningful direction; a zero vector would poison a
    # cosine index silently, so it is replaced by a single space, which the
    # tokenizer turns into a real (if uninformative) vector.
    return [text if text.strip() else " " for text in texts]


def is_local_model(model: str) -> bool:
    return resolve_local_name(model) is not None


def resolve_local_name(model: Any) -> str | None:
    """The local model id behind a request, or None when it names a provider."""
    raw = str(model or "").strip()
    if not raw:
        return DEFAULT_LOCAL_MODEL
    if raw.startswith(f"{LOCAL_PROVIDER_ID}/"):
        raw = raw[len(LOCAL_PROVIDER_ID) + 1 :]
    if raw in LOCAL_MODELS:
        return raw
    # Accept the upstream's own name too, so a config copied from fastembed's
    # documentation works.
    for public, (fastembed_id, _dimension) in LOCAL_MODELS.items():
        if raw.lower() == fastembed_id.lower():
            return public
    return None


def local_dimension(model: str) -> int:
    name = resolve_local_name(model) or DEFAULT_LOCAL_MODEL
    return LOCAL_MODELS[name][1]


def model_cache_dir() -> str:
    """Where downloaded ONNX weights live.

    fastembed defaults to the system temp directory, which is exactly the place
    a cleanup tool will empty — and re-downloading a model on a machine that is
    offline turns a working index into a broken one. ChatMock's own home is
    stable and already the place its state lives.
    """
    override = os.getenv("CHATMOCK_EMBEDDING_CACHE")
    if override and override.strip():
        return os.path.abspath(override.strip())
    return os.path.join(get_home_dir(), "embedding-models")


class _BatchSession:
    """A request-local view of a shared session. Reuse scratch space between runs."""

    def __init__(self, session, batches: int, release):
        self._session = session
        self._batches = batches
        self._release = release

    def __getattr__(self, name):
        return getattr(self._session, name)

    def run(self, output_names, input_feed, *args, **kwargs):
        self._batches -= 1
        if self._batches == 0 and not args and not kwargs:
            # Release unused arena blocks after the last batch, keeping
            # weights and the shared model available for the next query.
            return self._session.run(output_names, input_feed, self._release)
        return self._session.run(output_names, input_feed, *args, **kwargs)


def _embedding_factory(text_embedding):
    """Keep FastEmbed's model selection, with a session-local idle policy."""
    # FastEmbed is optional and its oldest supported releases don't all
    # provide this hook. Leave their original backend intact.
    try:
        from fastembed.text.onnx_embedding import OnnxTextEmbedding
    except ImportError:
        return text_embedding
    registry = getattr(text_embedding, "EMBEDDINGS_REGISTRY", ())
    if OnnxTextEmbedding not in registry or not hasattr(OnnxTextEmbedding, "add_extra_session_options"):
        return text_embedding

    class LocalOnnxEmbedding(OnnxTextEmbedding):
        @classmethod
        def add_extra_session_options(cls, session_options, extra_options):
            super().add_extra_session_options(session_options, extra_options)
            # Several Gardens can index at once. Let the existing workers
            # sleep between operators as well as after the final request.
            # Keep the model, thread count and batching unchanged.
            session_options.add_session_config_entry("session.intra_op.allow_spinning", "0")
            session_options.add_session_config_entry("session.force_spinning_stop", "1")

        def embed(self, documents, batch_size=256, parallel=None, **kwargs):
            session = getattr(self, "model", None)
            owner = self
            if (
                session is not None
                and parallel is None
                and isinstance(documents, list)
                and 0 < batch_size < len(documents)
            ):
                try:
                    from onnxruntime import RunOptions
                    if (
                        session.get_session_options().enable_cpu_mem_arena
                        and session.get_providers() == ["CPUExecutionProvider"]
                    ):
                        release = RunOptions()
                        release.add_run_config_entry("memory.enable_memory_arena_shrinkage", "cpu:0")
                        # Never swap the session on the shared engine. Another
                        # request may be halfway through its own iterator.
                        owner = copy(self)
                        if owner is not self:
                            batches = math.ceil(len(documents) / batch_size)
                            owner.model = _BatchSession(session, batches, release)
                except (ImportError, AttributeError, TypeError, RuntimeError):
                    owner = self  # Older FastEmbed or ONNX Runtime.
            return super(LocalOnnxEmbedding, owner).embed(
                documents, batch_size=batch_size, parallel=parallel, **kwargs
            )

    class LocalTextEmbedding(text_embedding):
        # Never change FastEmbed's registry for other users of the package.
        EMBEDDINGS_REGISTRY = [
            LocalOnnxEmbedding if entry is OnnxTextEmbedding else entry
            for entry in registry
        ]

    return LocalTextEmbedding


def _load_local(name: str):
    cached = _local_models.get(name)
    if cached is not None:
        return cached
    with _local_lock:
        cached = _local_models.get(name)
        if cached is not None:
            return cached
        try:
            from fastembed import TextEmbedding  # type: ignore import-not-found
        except Exception as exc:  # pragma: no cover - depends on the install
            raise EmbeddingError(503, f"{INSTALL_HINT} ({exc})") from exc
        fastembed_id = LOCAL_MODELS[name][0]
        cache_dir = model_cache_dir()
        try:
            os.makedirs(cache_dir, exist_ok=True)
            factory = _embedding_factory(TextEmbedding)
            model = factory(model_name=fastembed_id, cache_dir=cache_dir)
        except Exception as exc:
            # The first use downloads the ONNX weights; no network means no
            # model, and that is worth saying plainly.
            raise EmbeddingError(
                503,
                f"The local embedding model {fastembed_id} could not be loaded: {exc}",
            ) from exc
        _local_models[name] = model
        return model


def embed_local(model: str, texts: List[str]) -> Tuple[List[List[float]], str, int]:
    """Embed in-process. Returns (vectors, public model id, dimension)."""
    name = resolve_local_name(model) or DEFAULT_LOCAL_MODEL
    with _local_lock:
        _model_users[name] = _model_users.get(name, 0) + 1
    try:
        engine = _load_local(name)
        # Twos keep the peak small even before the last batch releases
        # scratch space. Changing the batch shape can also change the
        # numerical output of a quantized model.
        vectors = [[float(value) for value in vector] for vector in engine.embed(texts, batch_size=2)]
    except EmbeddingError:
        raise
    except Exception as exc:
        raise EmbeddingError(500, f"Local embedding failed: {exc}") from exc
    finally:
        _release_local(name)
    if len(vectors) != len(texts):
        raise EmbeddingError(500, "The local embedder returned the wrong number of vectors.")
    return vectors, f"{LOCAL_PROVIDER_ID}/{name}", LOCAL_MODELS[name][1]


def embed_remote(model: str, payload: Dict[str, Any]) -> Tuple[Dict[str, Any], str]:
    """Relay to a configured provider's own embeddings endpoint.

    The response body is returned as the provider sent it — an embeddings
    response has no ChatMock-specific fields to add, and re-encoding it would
    only risk dropping something a client wanted.
    """
    resolved = resolve_model(model)
    if resolved.provider.kind == KIND_CHATGPT_OAUTH:
        raise EmbeddingError(
            400,
            "The ChatGPT upstream has no embeddings endpoint. Use a `local/…` model, "
            "or prefix a provider that offers embeddings (for example `openai/text-embedding-3-small`).",
        )
    if resolved.provider.kind == KIND_ANTHROPIC:
        raise EmbeddingError(
            400, "Anthropic has no embeddings endpoint. Use a `local/…` model instead."
        )

    credentials = store.resolve_credentials(resolved.provider)
    if not credentials.usable:
        raise EmbeddingError(
            400,
            f"{resolved.provider.id} cannot serve embeddings: {credentials.reason}.",
        )

    body = {**payload, "model": resolved.upstream_model}
    url = f"{credentials.base_url}/embeddings"
    try:
        response = requests.post(
            url, headers=build_headers(credentials), json=body, timeout=120
        )
    except requests.RequestException as exc:
        raise EmbeddingError(502, f"{resolved.provider.id} could not be reached: {exc}") from exc

    if response.status_code >= 400:
        # Provider errors can echo request fields; only the status and a short
        # excerpt travel back, never the whole payload.
        excerpt = response.text[:400].replace("\n", " ")
        raise EmbeddingError(
            response.status_code,
            f"{resolved.provider.id} refused the embedding request: {excerpt}",
        )
    try:
        data = response.json()
    except ValueError as exc:
        raise EmbeddingError(502, f"{resolved.provider.id} returned a non-JSON body.") from exc
    if not isinstance(data, dict):
        raise EmbeddingError(502, f"{resolved.provider.id} returned an unexpected body.")
    return data, resolved.public_model


def embedding_model_entries() -> List[Dict[str, Any]]:
    """The local catalog, for a client that wants to know what is on offer.

    Deliberately not merged into ``/v1/models``: that list feeds Breadboard's
    chat-model pickers, and an embedding model shown there would be a model
    that produces no answer.
    """
    return [
        {
            "id": f"{LOCAL_PROVIDER_ID}/{public}",
            "object": "model",
            "owned_by": LOCAL_PROVIDER_ID,
            "dimensions": dimension,
            "upstream": fastembed_id,
        }
        for public, (fastembed_id, dimension) in LOCAL_MODELS.items()
    ]


def local_available() -> bool:
    """Whether an in-process embedding could run right now."""
    try:
        import fastembed  # noqa: F401
    except Exception:
        return False
    return True
