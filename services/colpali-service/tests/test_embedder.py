import sys
import unittest
from unittest.mock import Mock, patch

from breadboard_colpali.embedder import Embedder, EmbedderError


class EmbedderLifecycleTest(unittest.TestCase):
    def test_expired_timer_cannot_unload_after_a_new_use(self):
        embedder = Embedder()
        model = object()
        embedder._model = model
        with patch("threading.Timer", side_effect=lambda delay, callback: Mock(function=callback)):
            embedder.ensure_loaded()
            old_timer = embedder._timer
            embedder.ensure_loaded()
            current_timer = embedder._timer
            # cancel() cannot recall a callback already waiting for the model lock.
            with patch.dict(sys.modules, {"torch": None}):
                old_timer.function()
                self.assertIs(embedder._model, model)
                self.assertIs(embedder._timer, current_timer)
                current_timer.function()
                self.assertFalse(embedder.loaded)

    def test_broken_model_dependency_is_reported_and_can_be_retried(self):
        embedder = Embedder(idle_seconds=0)
        with patch.dict(sys.modules, {"torch": None}):
            with self.assertRaises(EmbedderError):
                embedder.ensure_loaded()
        self.assertIn("torch", embedder.load_error)
        self.assertFalse(embedder.loaded)
        with patch.dict(sys.modules, {"torch": Mock(), "colpali_engine.models": Mock()}):
            embedder.ensure_loaded()
        self.assertTrue(embedder.loaded)
        self.assertEqual(embedder.load_error, "")
