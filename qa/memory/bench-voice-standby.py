"""Offline Windows Voicebox readiness and standby measurement. Run with the Voicebox Python and -I -B."""

import argparse
import asyncio
import gc
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from unittest.mock import AsyncMock, patch


# The launcher runs Python in isolated mode, which excludes this directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from windows_process_memory import memory


def digest(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


async def run(root, first_use):
    start = time.perf_counter()
    from backend.main import app, config, database
    from backend.app import _run_startup, _run_shutdown
    from backend.routes.health import health
    from backend.routes.models import get_model_status
    from backend.routes.profiles import list_preset_voices
    from backend.database import session

    config.set_data_dir(root / "data")
    database.init_db()
    try:
        # The updater belongs to the standalone desktop app. Keep this run strictly offline.
        with patch("backend.services.cuda.check_and_update_cuda_binary", new=AsyncMock()), patch(
            "backend.services.rocm.check_and_update_rocm_binary", new=AsyncMock()
        ):
            await _run_startup(app)
            await asyncio.sleep(0)
        info = (await health()).model_dump()
        status = (await get_model_status()).model_dump()
        ready = time.perf_counter() - start
        presets = [await list_preset_voices(engine) for engine in ("kokoro", "qwen_custom_voice")]
        assert info["status"] == "healthy" and not info["model_loaded"]
        assert status["models"] and not any(m["loaded"] for m in status["models"])
        assert all(p["voices"] for p in presets)
        for _ in range(3):
            assert (await health()).model_dump() == info
            assert (await get_model_status()).model_dump() == status
        gc.collect()
        result = {
            "readySeconds": round(ready, 3),
            "models": len(status["models"]),
            "presets": [len(p["voices"]) for p in presets],
            "digest": digest([info, status, presets]),
            "memory": memory(),
            "standbyTorch": "torch" in sys.modules,
        }
        if first_use:
            from backend.services import tts, transcribe, llm
            from backend.backends import check_model_loaded, get_all_model_configs

            then = time.perf_counter()
            for get_model in (tts.get_tts_model, transcribe.get_whisper_model, llm.get_llm_model):
                model = get_model()
                assert model is get_model() and not model.is_loaded()
            assert "torch" in sys.modules
            assert not any(check_model_loaded(c) for c in get_all_model_configs())
            assert (await health()).model_dump() == info
            assert (await get_model_status()).model_dump() == status
            result["firstUseSeconds"] = round(time.perf_counter() - then, 3)
        return result
    finally:
        await _run_shutdown()
        if session.engine is not None:
            session.engine.dispose()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("voicebox", type=Path, help="directory containing backend/")
    parser.add_argument("--nonempty", action="store_true", help="simulate an existing local model cache")
    parser.add_argument("--first-use", action="store_true", help="create backend objects without loading weights")
    args = parser.parse_args()
    if sys.platform != "win32" or not sys.flags.isolated:
        parser.error("Use Windows and an isolated Python interpreter (-I).")
    sys.path.insert(0, str(args.voicebox.resolve(strict=True)))
    original = Path.cwd()
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        os.chdir(root)
        try:
            models = root / "models"
            models.mkdir()
            if args.nonempty:
                (models / "models--offline--fixture").mkdir()
            os.environ.update(
                VOICEBOX_AUTOINSTALL="true",
                VOICEBOX_MODELS_DIR=str(models),
                VOICEBOX_DATA_DIR=str(root / "data"),
                HF_HUB_CACHE=str(models),
                HF_HOME=str(root / "hf"),
                HF_HUB_OFFLINE="1",
                HF_HUB_DISABLE_TELEMETRY="1",
                TRANSFORMERS_OFFLINE="1",
                TORCHINDUCTOR_CACHE_DIR=str(root / "torch"),
                USERPROFILE=tmp, HOME=tmp, XDG_CACHE_HOME=tmp, APPDATA=tmp, LOCALAPPDATA=tmp,
                PYTHONDONTWRITEBYTECODE="1",
            )
            result = asyncio.run(run(root, args.first_use))
            result["shutdownTorch"] = "torch" in sys.modules
            print(json.dumps(result))
        finally:
            os.chdir(original)


if __name__ == "__main__":
    main()
