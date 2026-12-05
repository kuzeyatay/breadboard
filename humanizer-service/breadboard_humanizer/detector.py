"""Local AI-text detector: the scorer behind every humanizer score.

Breadboard used to score rewrites with ``lib/prose-score``, a deterministic count
of machine-writing patterns. Read against real output it often scored a genuine
improvement the same (11 before, 11 after) and the user judged it useless.

This is a trained classifier instead: ``desklib/ai-text-detector-v1.01``, a
DeBERTa-v3-large fine-tune (MIT), one of the strongest open detectors on the
RAID benchmark. Measured 2026-12-02 on this machine it scored five excerpts of
a 2009 human essay 0.03-0.17 and ten AI-styled drafts 1.00, so it separates
the two cleanly where the pattern count did not.

What the number is: the classifier's probability that a passage was machine
written, 0..1. It is one detector's opinion, not evidence of authorship, and
other detectors disagree. It runs on this machine; text never leaves it.

Long text is scored in paragraph-aligned chunks of about 200 words (the model
reads at most 768 tokens) and averaged, weighted by chunk length.
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import threading
import time
from dataclasses import dataclass
from typing import Any

#: Pinned so a score means the same thing on every machine and every day.
DETECTOR_REPO = "desklib/ai-text-detector-v1.01"
DETECTOR_REVISION = "5fdea974cd4287c61674951ec78803aa274e2fb7"
DETECTOR_FILES = (
    "config.json",
    "model.safetensors",
    "added_tokens.json",
    "special_tokens_map.json",
    "spm.model",
    "tokenizer.json",
    "tokenizer_config.json",
)
DETECTOR_WEIGHTS_SHA256 = "c024a1704c65f5a4bffeda58745c58fc0ed67d6ca07b158b068a257238815265"
DETECTOR_WEIGHTS_BYTES = 1_736_100_972
DETECTOR_LICENSE = "MIT"
DETECTOR_LABEL = "desklib AI-text detector v1.01"
#: A download never leaves the disk with less than this free.
MIN_FREE_AFTER_INSTALL_BYTES = 2 * 1024**3
#: After a failed install, checks report the failure for this long before retrying.
INSTALL_RETRY_SECONDS = 300.0

MAX_TOKENS = 768
CHUNK_WORDS = 200
#: Below this a classifier score is noise; such a passage is not scored.
MIN_WORDS = 25


def detector_directory() -> str:
    explicit = os.environ.get("BREADBOARD_HUMANIZER_MODELS_DIR", "").strip()
    if explicit:
        base = explicit
    else:
        home = os.environ.get("BREADBOARD_HUMANIZER_HOME", "").strip() or os.path.join(
            os.path.expanduser("~"), ".breadboard", "humanizer"
        )
        base = os.path.join(home, "models")
    return os.path.join(base, "detector", DETECTOR_REPO.replace("/", "--"), DETECTOR_REVISION)


def detector_installed(directory: str | None = None) -> bool:
    root = directory or detector_directory()
    if not all(os.path.isfile(os.path.join(root, name)) for name in DETECTOR_FILES):
        return False
    try:
        return os.path.getsize(os.path.join(root, "model.safetensors")) == DETECTOR_WEIGHTS_BYTES
    except OSError:
        return False


def _verified_weights(path: str) -> bool:
    with open(path, "rb") as handle:
        if os.fstat(handle.fileno()).st_size != DETECTOR_WEIGHTS_BYTES:
            return False
        digest = hashlib.sha256()
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest() == DETECTOR_WEIGHTS_SHA256


def install_detector(directory: str | None = None) -> None:
    """Fetch the pinned classifier. Publish its weights only after verification."""
    from filelock import FileLock
    from huggingface_hub import hf_hub_download

    root = directory or detector_directory()
    os.makedirs(root, exist_ok=True)
    with FileLock(os.path.join(root, ".install.lock")):
        staging = os.path.join(root, ".download")
        weights = "model.safetensors"
        pending = os.path.join(staging, weights)
        published = os.path.join(root, weights)
        # A previous release wrote the weights before checking their checksum.
        # Preserve a good legacy file even if small tokenizer files are missing.
        if os.path.isfile(published):
            if _verified_weights(published):
                for name in DETECTOR_FILES:
                    if not os.path.isfile(os.path.join(root, name)):
                        hf_hub_download(DETECTOR_REPO, name, revision=DETECTOR_REVISION, local_dir=root)
                return
            os.replace(published, published + ".rejected")
        retained = os.path.getsize(pending) if os.path.isfile(pending) else 0
        free = shutil.disk_usage(root).free
        if free < DETECTOR_WEIGHTS_BYTES - min(retained, DETECTOR_WEIGHTS_BYTES) + MIN_FREE_AFTER_INSTALL_BYTES:
            raise RuntimeError(
                f"not enough free disk space ({free / 1e9:.1f} GB free; the detector needs "
                "1.7 GB plus 2 GB left free). Set BREADBOARD_HUMANIZER_MODELS_DIR to a drive with room"
            )
        for name in DETECTOR_FILES:
            if name != weights:
                hf_hub_download(DETECTOR_REPO, name, revision=DETECTOR_REVISION, local_dir=root)
        hf_hub_download(DETECTOR_REPO, weights, revision=DETECTOR_REVISION, local_dir=staging)
        if not _verified_weights(pending):
            os.replace(pending, os.path.join(root, weights + ".rejected"))
            raise RuntimeError("the detector download did not match its pinned checksum")
        os.replace(pending, published)


_MASK_RE = re.compile(
    r"```.*?```|`[^`\n]+`|\$\$.*?\$\$|\\\[.*?\\\]|\\\(.*?\\\)|https?://\S+|\[\[[^\]]+\]\]|\[(\d+(?:[,–\-\s]+\d+)*)\]",
    re.S,
)


def _prose_only(text: str) -> str:
    """Code, formulas, links and citation markers are not anybody's sentences."""
    text = _MASK_RE.sub(" ", text)
    text = re.sub(r"^\s{0,3}#{1,6}\s.*$", " ", text, flags=re.M)  # headings
    text = re.sub(r"^\s*\|.*\|\s*$", " ", text, flags=re.M)  # table rows
    text = re.sub(r"[*_]{1,3}([^*_\n]+)[*_]{1,3}", r"\1", text)  # emphasis marks
    text = re.sub(r"^\s*(?:[-+*]|\d+[.)])\s+", "", text, flags=re.M)  # list markers
    return re.sub(r"[ \t]+", " ", text).strip()


def chunk_text(text: str, words: int = CHUNK_WORDS) -> list[str]:
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", _prose_only(text)) if p.strip()]
    out: list[str] = []
    current: list[str] = []
    for paragraph in paragraphs:
        current.append(paragraph)
        if sum(len(p.split()) for p in current) >= words:
            out.append("\n\n".join(current))
            current = []
    if current:
        tail = "\n\n".join(current)
        if out and len(tail.split()) < 60:
            out[-1] += "\n\n" + tail
        else:
            out.append(tail)
    return out


@dataclass
class DetectorScore:
    #: Probability the text is machine-written, 0..1; None when too short to score.
    probability: float | None
    words: int

    def as_dict(self) -> dict[str, Any]:
        return {"probability": self.probability, "words": self.words}


class AIDetector:
    """Lazy-loaded, thread-safe, background-installed classifier."""

    def __init__(self, directory: str | None = None, device: str = "auto") -> None:
        self._directory = directory
        self._requested_device = device
        self._lock = threading.Lock()
        self._model: Any = None
        self._tokenizer: Any = None
        self._device = "unloaded"
        self._install_thread: threading.Thread | None = None
        self.install_progress: dict[str, Any] | None = None
        self._install_failed_at = 0.0
        self._verified_weights_stat: tuple[int, int, int] | None = None
        self.load_error = ""
        #: monotonic time of the last score; the server unloads after idling.
        self.last_used = 0.0

    @property
    def directory(self) -> str:
        return self._directory or detector_directory()

    @property
    def device(self) -> str:
        return self._device

    def installed(self) -> bool:
        return detector_installed(self.directory)

    # -- install ---------------------------------------------------------
    def start_install(self) -> dict[str, Any]:
        with self._lock:
            if self.installed():
                return {"done": 1, "total": 1, "error": ""}
            if self._install_thread is None or not self._install_thread.is_alive():
                # A failed install keeps its reason visible for a while instead
                # of being wiped by an instant retry: the agent and the person
                # need to see "not enough disk space", not "downloading".
                failed = (self.install_progress or {}).get("error")
                if failed and time.monotonic() - self._install_failed_at < INSTALL_RETRY_SECONDS:
                    return dict(self.install_progress or {})
                print("[humanizer] detector_install_started", flush=True)
                self.install_progress = {"done": 0, "total": DETECTOR_WEIGHTS_BYTES, "error": ""}
                self._install_thread = threading.Thread(target=self._install, daemon=True)
                self._install_thread.start()
            return dict(self.install_progress or {})

    def _install(self) -> None:
        try:
            install_detector(self.directory)
            if self.install_progress is not None:
                self.install_progress["done"] = DETECTOR_WEIGHTS_BYTES
        except Exception as error:  # noqa: BLE001 - reported through progress
            self._install_failed_at = time.monotonic()
            print("[humanizer] detector_install_failed category=" + type(error).__name__, flush=True)
            if self.install_progress is not None:
                self.install_progress["error"] = (
                    "The AI-text detector could not be downloaded: " + str(error)[:300]
                )

    # -- inference -------------------------------------------------------
    def _ensure_loaded(self) -> None:
        if self._model is not None:
            return
        self._check_local_weights()
        import torch
        import torch.nn as nn
        from transformers import AutoConfig, AutoModel, AutoTokenizer, PreTrainedModel

        class DesklibAIDetectionModel(PreTrainedModel):  # the model card's head
            config_class = AutoConfig

            def __init__(self, config):  # type: ignore[no-untyped-def]
                super().__init__(config)
                self.model = AutoModel.from_config(config)
                self.classifier = nn.Linear(config.hidden_size, 1)
                self.init_weights()

            def forward(self, input_ids, attention_mask=None):  # type: ignore[no-untyped-def]
                hidden = self.model(input_ids, attention_mask=attention_mask)[0]
                mask = attention_mask.unsqueeze(-1).expand(hidden.size()).float()
                pooled = (hidden.float() * mask).sum(1) / mask.sum(1).clamp(min=1e-9)
                return self.classifier(pooled.to(self.classifier.weight.dtype))

        use_cuda = self._requested_device != "cpu" and torch.cuda.is_available()
        device = "cuda" if use_cuda else "cpu"
        tokenizer = AutoTokenizer.from_pretrained(self.directory, local_files_only=True)
        model = DesklibAIDetectionModel.from_pretrained(
            self.directory, dtype=torch.float16 if use_cuda else torch.float32, local_files_only=True
        )
        self._model = model.to(device).eval()
        self._tokenizer = tokenizer
        self._device = device

    def _check_local_weights(self) -> None:
        """Validate older caches on the first load and after the file changes."""
        from filelock import FileLock

        weights = os.path.join(self.directory, "model.safetensors")
        with FileLock(os.path.join(self.directory, ".install.lock")):
            metadata = os.stat(weights)
            identity = (metadata.st_ino, metadata.st_size, metadata.st_mtime_ns)
            if identity == self._verified_weights_stat:
                return
            if not _verified_weights(weights):
                os.replace(weights, weights + ".rejected")
                raise RuntimeError("the cached detector did not match its pinned checksum")
            self._verified_weights_stat = identity

    def unload(self) -> None:
        with self._lock:
            self._model = None
            self._tokenizer = None
            self._device = "unloaded"

    def _probability(self, chunk: str) -> float:
        import torch

        encoded = self._tokenizer(
            chunk, truncation=True, max_length=MAX_TOKENS, return_tensors="pt"
        ).to(self._device)
        with torch.no_grad():
            logit = self._model(encoded["input_ids"], encoded["attention_mask"])
        return float(torch.sigmoid(logit.float()).item())

    @property
    def loaded(self) -> bool:
        return self._model is not None

    def score(self, texts: list[str]) -> list[DetectorScore]:
        with self._lock:
            self.last_used = time.monotonic()
            try:
                self._ensure_loaded()
                self.load_error = ""
            except Exception as error:
                self.load_error = type(error).__name__ + ": " + str(error)[:300]
                raise
            out: list[DetectorScore] = []
            for text in texts:
                chunks = chunk_text(text)
                words = sum(len(c.split()) for c in chunks)
                if words < MIN_WORDS:
                    out.append(DetectorScore(probability=None, words=words))
                    continue
                weighted = sum(self._probability(c) * len(c.split()) for c in chunks)
                out.append(DetectorScore(probability=round(weighted / words, 4), words=words))
            return out
