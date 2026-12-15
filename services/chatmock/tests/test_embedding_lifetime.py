from __future__ import annotations

import threading
import unittest
from unittest.mock import patch

from chatmock import embeddings as models


class EmbeddingLifetimeTests(unittest.TestCase):
    def setUp(self):
        for name, value in {
            "_local_models": {}, "_model_users": {}, "_last_used": {},
            "_reaper": None, "IDLE_UNLOAD_SECONDS": 600, "_independent_expiry": True,
        }.items():
            self.enterContext(patch.object(models, name, value))

    def test_only_unused_models_expire_and_control_keeps_shared_window(self):
        models._local_models.update(first=object(), second=object())
        models._last_used.update(first=0, second=400)
        models._model_users["second"] = 1
        with patch.object(models.time, "monotonic", return_value=450), patch.object(models, "_reaper", object()):
            models._release_local("second")
        self.assertEqual(models._retire_idle(599), ([], 1))
        first = models._local_models["first"]
        self.assertEqual(models._retire_idle(600), ([first], 450))
        self.assertEqual(list(models._local_models), ["second"])
        models._local_models["third"] = object()
        models._last_used["third"] = 601
        models._model_users["second"] = 1
        with patch.object(models, "_independent_expiry", False), patch.object(models, "_reaper", object()):
            with patch.object(models.time, "monotonic", return_value=700):
                models._release_local("second")
            self.assertEqual(models._retire_idle(1250), ([], 50))

    def test_last_user_releases_engine_even_after_failure(self):
        name = models.DEFAULT_LOCAL_MODEL
        models._model_users[name] = 1
        with patch.object(models, "_load_local", side_effect=models.EmbeddingError(503, "failed")):
            with self.assertRaises(models.EmbeddingError) as failure:
                models.embed_local(name, ["fixture"])
        self.assertEqual(failure.exception.status, 503)
        self.assertEqual(models._model_users, {name: 1})
        models._release_local(name)
        self.assertEqual(models._model_users, {})
        self.assertIsNone(models._reaper)

    def test_overlapping_calls_cannot_unload_active_engine(self):
        name = models.DEFAULT_LOCAL_MODEL
        barrier = threading.Barrier(3, timeout=5)
        release = threading.Event()
        results = []

        class FakeEngine:
            def embed(self, texts, batch_size):
                barrier.wait()
                release.wait(timeout=5)
                yield [1.0, 0.0]

        engine = models._local_models[name] = FakeEngine()
        models._last_used[name] = 0
        with patch.object(models, "_reaper", object()):
            threads = [threading.Thread(target=lambda: results.append(models.embed_local(name, ["text"]))) for _ in range(2)]
            for thread in threads:
                thread.start()
            try:
                barrier.wait()
                with models._local_lock:
                    self.assertEqual(models._model_users[name], 2)
                    self.assertEqual(models._retire_idle(10000), ([], None))
                    self.assertIs(models._local_models[name], engine)
            finally:
                release.set()
                for thread in threads:
                    thread.join(timeout=5)
            self.assertEqual(len(results), 2)
            self.assertEqual(models._model_users, {})
            self.assertEqual(models._retire_idle(models._last_used[name] + 600), ([engine], None))

    def test_reaper_exits_at_idle_deadline_without_polling(self):
        models._local_models["first"] = object()
        models._last_used["first"] = 0
        models._reaper = object()
        with patch.object(models.time, "monotonic", side_effect=[2, 600]), \
                patch.object(models.time, "sleep") as sleep, patch.object(models.gc, "collect") as collect:
            models._reap_idle_models()
        sleep.assert_called_once_with(598)
        collect.assert_called_once()
        self.assertFalse(models._local_models)
        self.assertIsNone(models._reaper)
