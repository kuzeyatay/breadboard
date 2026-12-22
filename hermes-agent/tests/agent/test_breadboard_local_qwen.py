from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent import auxiliary_client as aux
from agent.context_compressor import ContextCompressor


QWEN = "custom/qwen3.5-4b"
RUNTIME = {"provider": "custom", "model": QWEN, "base_url": "http://127.0.0.1:8765/v1"}


def test_local_tool_headroom_survives_model_switch(monkeypatch):
    monkeypatch.setenv("BREADBOARD_RUNTIME_V2_ACTIVE", "true")
    compressor = ContextCompressor(**RUNTIME, config_context_length=65536, threshold_tokens_cap=120000)
    assert compressor.threshold_tokens == 49152
    compressor.update_model("other", 256000, provider="custom")
    assert compressor.threshold_tokens == 120000
    compressor.update_model(QWEN, 131072, provider="custom")
    assert compressor.threshold_tokens == 49152


@pytest.mark.asyncio
@pytest.mark.parametrize("asynchronous", [False, True])
async def test_auxiliary_failure_never_uses_shared_default(monkeypatch, asynchronous):
    monkeypatch.setenv("BREADBOARD_RUNTIME_V2_ACTIVE", "true")
    client = MagicMock()
    client.base_url = RUNTIME["base_url"]
    create = AsyncMock() if asynchronous else MagicMock()
    create.side_effect = RuntimeError("429 too many requests")
    client.chat.completions.create = create
    with (
        patch.object(aux, "_get_cached_client", return_value=(client, QWEN)) as cached,
        patch.object(aux, "_try_configured_fallback_chain") as fallback,
        patch.object(aux, "_transient_retry_count", return_value=0),
        pytest.raises(RuntimeError, match="429"),
    ):
        args = dict(task="compression", main_runtime=RUNTIME, model="default",
                    messages=[{"role": "user", "content": "Summarize."}])
        if asynchronous:
            await aux.async_call_llm(**args)
        else:
            aux.call_llm(**args)
    assert cached.call_args.args == ("custom", QWEN)
    assert create.call_args.kwargs["model"] == QWEN
    assert create.call_args.kwargs["extra_body"]["allow_model_fallback"] is False
    fallback.assert_not_called()
