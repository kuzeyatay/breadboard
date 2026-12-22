"""The model list and device probe must not load a model to report its status."""

from concurrent.futures import Future
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from backend import backends
from backend.utils import device_status as device


class StandbyTests(unittest.TestCase):
    def test_only_empty_managed_desktop_cache_is_eligible(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(
            os.environ, VOICEBOX_AUTOINSTALL="true", VOICEBOX_MODELS_DIR=tmp
        ), patch.object(sys, "platform", "win32"):
            self.assertTrue(device._empty_desktop_cache())
            with patch.object(sys, "frozen", True, create=True):
                self.assertFalse(device._empty_desktop_cache())
            with patch.dict(os.environ, VOICEBOX_AUTOINSTALL="false"):
                self.assertFalse(device._empty_desktop_cache())
            with patch.object(sys, "platform", "linux"):
                self.assertFalse(device._empty_desktop_cache())
            (Path(tmp) / "existing-model").mkdir()
            self.assertFalse(device._empty_desktop_cache())
        with patch.dict(os.environ, VOICEBOX_AUTOINSTALL="true", VOICEBOX_MODELS_DIR=tmp):
            self.assertFalse(device._empty_desktop_cache())

    def test_probe_runs_once_then_actual_process_takes_over(self):
        probe = Mock(return_value={"gpu_type": "standby"})
        with patch.dict(sys.modules), patch.object(device, "DEFER_INFERENCE", True), patch.object(
            device, "_idle_device", probe
        ), patch.object(device, "_inspect_device", return_value={"gpu_type": "active"}) as local:
            sys.modules.pop("torch", None)
            device.start_device_probe.cache_clear()
            self.addCleanup(device.start_device_probe.cache_clear)
            self.assertIs(device.start_device_probe(), device.start_device_probe())
            self.assertEqual(device.device_status()["gpu_type"], "standby")
            self.assertEqual(device.device_status()["gpu_type"], "standby")
            probe.assert_called_once_with()
            local.assert_not_called()
            sys.modules["torch"] = Mock()
            self.assertEqual(device.device_status()["gpu_type"], "active")
            local.assert_called_once_with()

    def test_failed_probe_uses_normal_device_discovery(self):
        for fault in [ValueError(), OSError(), subprocess.TimeoutExpired("probe", 180)]:
            future = Future()
            future.set_exception(fault)
            with patch.dict(sys.modules), patch.object(
                device, "start_device_probe", return_value=future
            ), patch.object(device, "_inspect_device", return_value={"gpu_type": "local"}):
                sys.modules.pop("torch", None)
                with self.assertLogs(device.__name__, level="WARNING") as logs:
                    self.assertEqual(device.device_status()["gpu_type"], "local")
                self.assertIn(type(fault).__name__, logs.output[0])

    def test_model_sizes_and_unloaded_backends(self):
        with patch.object(backends, "_tts_backends", {}), patch.object(
            backends, "_llm_backends", {}
        ), patch.object(backends, "_stt_backend", None):
            configs = backends.get_all_model_configs()
            self.assertTrue(configs)
            for config in configs:
                self.assertFalse(backends.check_model_loaded(config))
                self.assertIsNone(backends.existing_backend(config.engine))

            for config in configs:
                instance = Mock(model_size=config.model_size, _current_model_size=None)
                instance.is_loaded.return_value = True
                if config.engine == "whisper":
                    backends._stt_backend = instance
                elif config.engine == "qwen_llm":
                    backends._llm_backends[config.engine] = instance
                else:
                    backends._tts_backends[config.engine] = instance
                self.assertTrue(backends.check_model_loaded(config), config.engine)
                if config.engine in ("qwen", "qwen_custom_voice", "qwen_llm", "whisper"):
                    instance.model_size = "another-size"
                    self.assertFalse(backends.check_model_loaded(config))
                    if config.engine != "whisper" and config.model_size:
                        instance._current_model_size = config.model_size
                        self.assertTrue(backends.check_model_loaded(config))
                instance.is_loaded.return_value = False
                self.assertFalse(backends.check_model_loaded(config))


if __name__ == "__main__":
    unittest.main()
