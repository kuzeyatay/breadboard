"""Test doubles."""

from __future__ import annotations


def word_tokens(text: str) -> int:
    """A stand-in tokenizer. Roughly BPE-shaped: words plus punctuation."""
    return len(text.split()) + text.count(",") + text.count(".")
