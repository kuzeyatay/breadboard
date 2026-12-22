"""Contract for Breadboard's single-model, loopback llama.cpp endpoint."""

from __future__ import annotations

import json
import os
from pathlib import Path
import time
from urllib.parse import urlsplit

import requests

from . import store
from .types import ProviderError


ALIAS = "qwen3.5-4b"
MODEL = f"custom/{ALIAS}"


def matches(model: object) -> bool:
    return isinstance(model, str) and model.strip().lower() in (ALIAS, MODEL)


def request_chat(credentials: store.ResolvedCredentials, payload: dict) -> requests.Response:
    context_length(credentials, wait=True)
    # A full-slot prefill plus generation can outlast the shared 300 s
    # deadline. Keep a finite inactivity limit and never retry a sent POST.
    with requests.Session() as session:
        session.trust_env = False
        try:
            response = session.post(
                (credentials.base_url or "").rstrip("/") + "/chat/completions",
                json=payload, stream=payload["stream"], timeout=(5, 900),
                allow_redirects=False,
            )
        except requests.RequestException as exc:
            raise ProviderError("Local Qwen stopped responding.", phase="transport") from exc
        if 300 <= response.status_code < 400:
            response.close()
            raise ProviderError("Local Qwen refused a redirect to another server.")
        return response


def context_length(credentials: store.ResolvedCredentials, *, wait: bool = False) -> int:
    """Check the loaded weights before sending a prompt. llama.cpp can accept
    arbitrary model IDs while serving whichever GGUF was loaded on its port.
    """
    base = (credentials.base_url or "").rstrip("/")
    url = urlsplit(base)
    if (not credentials.usable or url.scheme != "http"
            or url.hostname not in ("127.0.0.1", "localhost", "::1")
            or url.username is not None or url.path != "/v1" or url.query or url.fragment):
        raise ProviderError("Local Qwen needs its enabled loopback llama.cpp endpoint.")

    profile = Path(store.settings_path()).with_name("local-qwen.json")
    try:
        settings = json.loads(profile.read_text(encoding="utf-8")) if profile.exists() else {}
        expected = settings.get("modelPath")
        if expected and (base != f"http://127.0.0.1:{settings['port']}/v1"
                         or not Path(expected).is_file()):
            raise ProviderError("Local Qwen is unavailable. Check the model drive and port.")
    except (AttributeError, KeyError, OSError, TypeError, ValueError) as exc:
        raise ProviderError("Local Qwen has an invalid launch profile.") from exc

    # A cold start from removable storage can take tens of seconds. Poll only
    # readiness, never replay a generation that might have already started.
    deadline = time.monotonic() + (90 if wait else 0)
    with requests.Session() as session:
        session.trust_env = False
        while True:
            try:
                with session.get(base[:-3] + "/props", timeout=(1, 5 if wait else 1),
                                 allow_redirects=False) as response:
                    if response.status_code == 200:
                        props = response.json()
                        break
                    if response.status_code != 503:
                        raise ProviderError("The local Qwen endpoint did not return model details.")
            except (requests.RequestException, ValueError) as exc:
                raise ProviderError("Local Qwen is unreachable. Check the drive and llama.cpp server.") from exc
            if time.monotonic() >= deadline:
                raise ProviderError("Local Qwen is still loading. Try again when it is ready.")
            time.sleep(0.5)

    try:
        path = props["model_path"]
        size = props["default_generation_settings"]["n_ctx"]
        if (props["model_alias"] == ALIAS and type(size) is int and size > 0
                and (os.path.normcase(path) == os.path.normcase(expected) if expected
                     else Path(path).name.lower().startswith(ALIAS + "-"))):
            return size
    except (KeyError, TypeError):
        pass
    raise ProviderError("The local server is not serving the selected Qwen weights. Request stopped.")
