"""The local AI-text detector that scores every rewrite.

The classifier itself is faked; what is pinned here is the contract around it:
the pin, the masking and chunking, that a too-short passage is not scored, that
/humanize carries both scores, that /detect answers or reports its download,
and that a scorer failure never costs the user a finished rewrite.
"""

import io
import threading
import unittest
from contextlib import redirect_stdout
from http.server import ThreadingHTTPServer

from breadboard_humanizer import detector as detector_module
from breadboard_humanizer.detector import chunk_text
from breadboard_humanizer.server import build_handler

from .test_server import SECRET, FakeDetector, request

LONG = (
    "The committee met on Tuesday to review the proposal. Several members raised "
    "concerns about the timeline, and the chair asked for a revised schedule by the "
    "end of the month. Nobody objected to the budget itself."
)


class DetectorUnitTest(unittest.TestCase):
    def test_the_detector_is_pinned(self):
        self.assertEqual(detector_module.DETECTOR_REPO, "desklib/ai-text-detector-v1.01")
        self.assertRegex(detector_module.DETECTOR_REVISION, r"^[0-9a-f]{40}$")
        self.assertRegex(detector_module.DETECTOR_WEIGHTS_SHA256, r"^[0-9a-f]{64}$")
        self.assertEqual(detector_module.DETECTOR_LICENSE, "MIT")

    def test_code_links_formulas_and_citations_are_not_scored_as_prose(self):
        text = "Run `make build` now, see https://example.com/x and \\(x^2\\) [3, 4].\n\n```py\nprint(1)\n```"
        chunk = " ".join(chunk_text(text))
        for leaked in ("make build", "example.com", "x^2", "[3, 4]", "print(1)"):
            self.assertNotIn(leaked, chunk)

    def test_long_text_is_chunked_on_paragraphs(self):
        text = "\n\n".join([LONG] * 12)
        chunks = chunk_text(text)
        self.assertGreater(len(chunks), 1)
        self.assertEqual(sum(len(c.split()) for c in chunks), 12 * len(LONG.split()))

    def test_not_installed_when_files_are_missing(self):
        import tempfile

        self.assertFalse(detector_module.detector_installed(tempfile.mkdtemp()))


class InstallFailureTest(unittest.TestCase):
    def test_interrupted_or_rejected_download_is_invisible_and_retry_publishes_once(self):
        import hashlib
        import tempfile
        from concurrent.futures import ThreadPoolExecutor
        from pathlib import Path
        from unittest import mock

        valid = b"fixture weights"
        invalid = b"damaged weights"
        self.assertEqual(len(valid), len(invalid))
        with tempfile.TemporaryDirectory() as root:
            calls = []
            def download(repo, name, *, revision, local_dir):
                self.assertEqual((repo, revision), (detector_module.DETECTOR_REPO, detector_module.DETECTOR_REVISION))
                dest = Path(local_dir, name)
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data if name == "model.safetensors" else b"fixture config")
                calls.append(name)
                self.assertFalse(detector_module.detector_installed(root))
                return str(dest)

            data = invalid
            with (mock.patch("huggingface_hub.hf_hub_download", side_effect=download),
                  mock.patch.object(detector_module, "DETECTOR_WEIGHTS_BYTES", len(valid)),
                  mock.patch.object(detector_module, "DETECTOR_WEIGHTS_SHA256", hashlib.sha256(valid).hexdigest()),
                  mock.patch.object(detector_module, "MIN_FREE_AFTER_INSTALL_BYTES", 0)):
                with self.assertRaisesRegex(RuntimeError, "checksum"):
                    detector_module.install_detector(root)
                self.assertFalse(detector_module.detector_installed(root))
                self.assertEqual(Path(root, "model.safetensors.rejected").read_bytes(), invalid)
                # Simulate the process exiting between the download and publication.
                Path(root, ".download", "model.safetensors").write_bytes(valid)
                self.assertFalse(detector_module.detector_installed(root))
                data = valid
                calls.clear()
                with ThreadPoolExecutor(2) as pool:
                    list(pool.map(detector_module.install_detector, (root, root)))
                self.assertEqual(sorted(calls), sorted(detector_module.DETECTOR_FILES))
                self.assertTrue(detector_module.detector_installed(root))
                self.assertEqual(Path(root, "model.safetensors").read_bytes(), valid)
                # Legacy caches could contain full-length, unverified weights.
                detector = detector_module.AIDetector(directory=root)
                Path(root, "model.safetensors").write_bytes(invalid)
                with self.assertRaisesRegex(RuntimeError, "checksum"):
                    detector._check_local_weights()
                self.assertFalse(detector.installed())
                detector_module.install_detector(root)
                detector._check_local_weights()
                with mock.patch.object(detector_module, "_verified_weights", side_effect=AssertionError):
                    detector._check_local_weights()

    def test_successful_load_retry_clears_failed_health(self):
        from unittest import mock
        from breadboard_humanizer.server import detector_state

        detector = detector_module.AIDetector()
        with (mock.patch.object(detector, "installed", return_value=True),
              mock.patch.object(detector, "_ensure_loaded", side_effect=[RuntimeError("busy device"), None])):
            with self.assertRaisesRegex(RuntimeError, "busy device"):
                detector.score([])
            self.assertEqual(detector_state(detector), "error")
            self.assertEqual(detector.score([]), [])
            self.assertEqual(detector_state(detector), "ready")

    def test_first_use_allows_download_while_preserving_explicit_offline_mode(self):
        import os
        from unittest import mock
        from breadboard_humanizer.__main__ import _configure_offline_telemetry

        with mock.patch.dict(os.environ, {}, clear=True):
            _configure_offline_telemetry()
            self.assertNotIn("HF_HUB_OFFLINE", os.environ)
            os.environ["HF_HUB_OFFLINE"] = "1"
            _configure_offline_telemetry()
            self.assertEqual(os.environ["HF_HUB_OFFLINE"], "1")

    def test_a_refused_install_keeps_its_reason_instead_of_restarting(self):
        import shutil
        import tempfile
        from unittest import mock

        # Load the optional dependency before the worker starts. Even on
        # slow disks this refusal test must never request real model files.
        with tempfile.TemporaryDirectory() as root, mock.patch(
            "huggingface_hub.hf_hub_download",
            side_effect=AssertionError("a refused install must not download"),
        ) as download:
            detector = detector_module.AIDetector(directory=root)
            full = shutil._ntuple_diskusage(10, 10, 0) if hasattr(shutil, "_ntuple_diskusage") else (10, 10, 0)
            with mock.patch("shutil.disk_usage", return_value=full), redirect_stdout(io.StringIO()) as out:
                detector.start_install()
                detector._install_thread.join(30)
                self.assertFalse(detector._install_thread.is_alive())
                again = detector.start_install()
            self.assertIn("disk space", again["error"])
            self.assertFalse(detector._install_thread.is_alive())
            self.assertIn("detector_install_failed category=RuntimeError", out.getvalue())
            # After the retry window it tries again.
            detector._install_failed_at -= detector_module.INSTALL_RETRY_SECONDS + 1
            with mock.patch("shutil.disk_usage", return_value=full), redirect_stdout(io.StringIO()):
                retried = detector.start_install()
                detector._install_thread.join(30)
                self.assertFalse(detector._install_thread.is_alive())
            self.assertEqual(retried["error"], "")
            download.assert_not_called()


class _Server(unittest.TestCase):
    detector_kwargs: dict = {}

    def setUp(self):
        self.detector = FakeDetector(**self.detector_kwargs)
        self.stdout = io.StringIO()
        self.httpd = ThreadingHTTPServer(
            ("127.0.0.1", 0), build_handler(SECRET, self.detector)
        )
        self.httpd.daemon_threads = True
        self.base = "http://127.0.0.1:" + str(self.httpd.server_address[1])
        self._redirect = redirect_stdout(self.stdout)
        self._redirect.__enter__()
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self._redirect.__exit__(None, None, None)


class DetectorRoutesTest(_Server):
    def test_detect_scores_each_text(self):
        status, body = request(self.base + "/detect", method="POST", payload={"texts": [LONG, "short"]})
        self.assertEqual(status, 200, body)
        self.assertEqual([s["probability"] for s in body["scores"]], [0.12, None])

    def test_health_reports_the_detector(self):
        _, body = request(self.base + "/health")
        self.assertEqual(body["detectorState"], "ready")


class DetectorInstallingTest(_Server):
    detector_kwargs = {"installed": False}

    def test_detect_reports_the_download_and_starts_it(self):
        status, body = request(self.base + "/detect", method="POST", payload={"texts": [LONG]})
        self.assertEqual(status, 409)
        self.assertEqual(body["error"], "detector_installing")
        self.assertEqual(self.detector.started, 1)

    def test_check_still_reports_flags_while_downloading(self):
        status, body = request(self.base + "/check", method="POST",
                               payload={"original": LONG, "rewrite": LONG + " It cost $400."})
        self.assertEqual(status, 200, body)
        self.assertFalse(body["detectorAvailable"])
        self.assertEqual(body["detector"]["unavailable"]["error"], "detector_installing")
        self.assertTrue(body["paragraphs"][0]["flags"])
        # Callers may wait and ask again while it downloads.
        self.assertEqual(body["detector"]["unavailable"]["retryAfterSeconds"], 15)

    def test_a_failed_install_is_reported_as_failed_not_downloading(self):
        def failed():
            self.detector.install_progress = {"done": 0, "total": 1, "error": "not enough free disk space"}
            return dict(self.detector.install_progress)

        self.detector.start_install = failed
        _, body = request(self.base + "/check", method="POST", payload={"original": LONG, "rewrite": LONG})
        unavailable = body["detector"]["unavailable"]
        self.assertEqual(unavailable["error"], "detector_install_failed")
        self.assertIn("disk space", unavailable["detail"])
        self.assertNotIn("retryAfterSeconds", unavailable)


class DetectorFailureTest(_Server):
    detector_kwargs = {"fail": True}

    def test_a_scorer_failure_still_returns_the_flags(self):
        status, body = request(self.base + "/check", method="POST", payload={"original": LONG, "rewrite": LONG})
        self.assertEqual(status, 200, body)
        self.assertFalse(body["detectorAvailable"])
        self.assertEqual(body["detector"]["unavailable"]["error"], "detector_unavailable")
