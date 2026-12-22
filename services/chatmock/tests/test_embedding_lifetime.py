from __future__ import annotations

import os
import sys
import threading
import unittest
from types import ModuleType
from unittest.mock import Mock, call, patch

from chatmock import embeddings as models


class EmbeddingLifetimeTests(unittest.TestCase):
    def test_idle_policy_is_local_and_preserves_fastembed_options_and_backends(self):
        class Backend:
            @classmethod
            def add_extra_session_options(cls, options, extra):
                options.inherited(extra)

        class Wrapper:
            EMBEDDINGS_REGISTRY = [str, Backend, int]

        module = ModuleType("fastembed.text.onnx_embedding")
        module.OnnxTextEmbedding = Backend
        with patch.dict(sys.modules, {module.__name__: module}):
            local = models._embedding_factory(Wrapper)
            self.assertIs(models._embedding_factory(object), object)
            self.assertEqual(Wrapper.EMBEDDINGS_REGISTRY, [str, Backend, int])
            first, backend, last = local.EMBEDDINGS_REGISTRY
            self.assertEqual((first, last), (str, int))
            self.assertTrue(issubclass(backend, Backend))
            options = Mock()
            backend.add_extra_session_options(options, {"enable_cpu_mem_arena": False})
            options.inherited.assert_called_once_with({"enable_cpu_mem_arena": False})
            self.assertEqual(options.add_session_config_entry.call_args_list, [
                call("session.intra_op.allow_spinning", "0"),
                call("session.force_spinning_stop", "1"),
            ])

    def _local_backend(self):
        class Backend:
            @classmethod
            def add_extra_session_options(cls, options, extra):
                pass

            def embed(self, documents, batch_size=256, parallel=None, **kwargs):
                for start in range(0, len(documents), batch_size):
                    yield self.model.run(None, documents[start:start + batch_size], **kwargs)

        class Wrapper:
            EMBEDDINGS_REGISTRY = [Backend]

        module = ModuleType("fastembed.text.onnx_embedding")
        module.OnnxTextEmbedding = Backend
        runtime = ModuleType("onnxruntime")
        runtime.RunOptions = Mock(side_effect=Mock)
        self.enterContext(patch.dict(sys.modules, {module.__name__: module, "onnxruntime": runtime}))
        backend = models._embedding_factory(Wrapper).EMBEDDINGS_REGISTRY[0]()
        backend.model = Mock()
        backend.model.run.side_effect = lambda *a, **kwargs: (a[1], a[2:], kwargs)
        backend.model.get_session_options.return_value.enable_cpu_mem_arena = True
        backend.model.get_providers.return_value = ["CPUExecutionProvider"]
        return backend, runtime.RunOptions

    def test_only_the_last_batch_in_each_interleaved_request_releases_scratch(self):
        backend, options = self._local_backend()
        shared = backend.model
        first = iter(backend.embed(["a", "b", "c"], batch_size=2))
        second = iter(backend.embed(["d", "e", "f", "g", "h", "i"], batch_size=2))
        self.assertEqual(next(first), (["a", "b"], (), {}))
        self.assertEqual(next(second), (["d", "e"], (), {}))
        self.assertEqual(list(backend.embed(["one"], batch_size=2)), [(["one"], (), {})])
        self.assertEqual(next(second), (["f", "g"], (), {}))
        tail1, tail2 = next(first), next(second)
        self.assertEqual((tail1[0], tail2[0]), (["c"], ["h", "i"]))
        self.assertIsNot(tail1[1][0], tail2[1][0])
        for tail in (tail1, tail2):
            tail[1][0].add_run_config_entry.assert_called_once_with(
                "memory.enable_memory_arena_shrinkage", "cpu:0"
            )
        self.assertEqual((list(first), list(second)), ([], []))
        self.assertEqual(options.call_count, 2)
        self.assertIs(backend.model, shared)

    def test_no_arena_policy_for_other_providers_or_explicit_run_options(self):
        backend, options = self._local_backend()
        session = backend.model
        data = ["a", "b"]
        plain = [(["a"], (), {}), (["b"], (), {})]
        session.get_providers.return_value = ["CUDAExecutionProvider", "CPUExecutionProvider"]
        self.assertEqual(list(backend.embed(data, batch_size=1)), plain)
        session.get_providers.return_value = ["CPUExecutionProvider"]
        session.get_session_options.return_value.enable_cpu_mem_arena = False
        self.assertEqual(list(backend.embed(data, batch_size=1)), plain)
        session.get_session_options.return_value.enable_cpu_mem_arena = True
        self.assertEqual(list(backend.embed(data, batch_size=1, parallel=4)), plain)
        options.assert_not_called()
        explicit = object()
        results = list(backend.embed(data, batch_size=1, run_options=explicit))
        self.assertEqual(results, [([x], (), {"run_options": explicit}) for x in data])
        options.side_effect = AttributeError("unsupported")
        self.assertEqual(list(backend.embed(data, batch_size=1)), plain)
        self.assertIs(backend.model, session)

    def test_older_fastembed_registries_fall_back_unchanged(self):
        class Wrapper:
            EMBEDDINGS_REGISTRY = [str]

        module = ModuleType("fastembed.text.onnx_embedding")
        module.OnnxTextEmbedding = str
        with patch.dict(sys.modules, {module.__name__: module}):
            self.assertIs(models._embedding_factory(Wrapper), Wrapper)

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

    def test_invalid_idle_settings_cannot_prevent_chatmock_startup(self):
        for value in ("not-a-number", "NaN", "inf", "-inf", "1e9999", ""):
            with patch.dict(os.environ, {"CHATMOCK_EMBEDDING_IDLE_SECONDS": value}):
                self.assertEqual(models._idle_seconds(), 600)
        with patch.dict(os.environ, {"CHATMOCK_EMBEDDING_IDLE_SECONDS": "0"}):
            self.assertEqual(models._idle_seconds(), 0)

    def test_reaper_start_failure_preserves_result_and_retries_on_next_release(self):
        name = models.DEFAULT_LOCAL_MODEL

        class FakeEngine:
            def embed(self, texts, batch_size):
                yield [1.0, 0.0]

        models._local_models.update({name: FakeEngine(), "active": object()})
        models._model_users["active"] = 1
        with patch.object(models.threading, "Thread") as thread:
            thread.return_value.start.side_effect = [RuntimeError("thread unavailable"), None]
            self.assertEqual(models.embed_local(name, ["fixture"])[0], [[1.0, 0.0]])
            self.assertIsNone(models._reaper)
            self.assertEqual(list(models._local_models), ["active"])
            self.assertNotIn(name, models._last_used)
            models._release_local("active")
            self.assertIs(models._reaper, thread.return_value)
            self.assertEqual(thread.return_value.start.call_count, 2)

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
