"""The loopback HTTP surface: authentication, limits, health, the removed
rewriter, and log hygiene. The detector is faked (see test_detector.py)."""

import io
import json
import threading
import unittest
import urllib.error
import urllib.request
from contextlib import redirect_stdout
from http.server import ThreadingHTTPServer

from breadboard_humanizer.detector import DetectorScore
from breadboard_humanizer.server import build_handler

from .fixtures import ACCEPTANCE_MARKDOWN

SECRET = "test-secret-value"


def request(url, *, method="GET", token=SECRET, payload=None, raw=None, headers=None):
    body = raw if raw is not None else (json.dumps(payload).encode("utf-8") if payload is not None else None)
    request_headers = {"Content-Type": "application/json", "Connection": "close"}
    if token is not None:
        request_headers["Authorization"] = "Bearer " + token
    request_headers.update(headers or {})
    call = urllib.request.Request(url, data=body, headers=request_headers, method=method)
    try:
        with urllib.request.urlopen(call, timeout=60) as response:  # noqa: S310 - loopback only
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        with error:
            payload = error.read().decode("utf-8")
        return error.code, (json.loads(payload) if payload else {})


class FakeDetector:
    """Scores by a rule: text containing "delve" reads as machine-written."""

    def __init__(self, installed=True, fail=False):
        self._installed = installed
        self._fail = fail
        self.install_progress = None
        self.load_error = ""
        self.device = "cpu"
        self.loaded = False
        self.started = 0
        self.calls = []

    def installed(self):
        return self._installed

    def start_install(self):
        self.started += 1
        self.install_progress = {"done": 0, "total": 1, "error": ""}
        return dict(self.install_progress)

    def score(self, texts):
        if self._fail:
            raise RuntimeError("boom")
        self.loaded = True
        self.calls.append(list(texts))
        out = []
        for text in texts:
            words = len(text.split())
            if words < 25:
                out.append(DetectorScore(probability=None, words=words))
            else:
                out.append(DetectorScore(probability=0.97 if "delve" in text.lower() else 0.12, words=words))
        return out

    def unload(self):
        self.loaded = False


class ServerTestCase(unittest.TestCase):
    detector_kwargs: dict = {}

    def setUp(self):
        self.detector = FakeDetector(**self.detector_kwargs)
        self.stdout = io.StringIO()
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), build_handler(SECRET, self.detector))
        self.httpd.daemon_threads = True
        self.base = "http://127.0.0.1:" + str(self.httpd.server_address[1])
        self._redirect = redirect_stdout(self.stdout)
        self._redirect.__enter__()
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self._redirect.__exit__(None, None, None)


class AuthenticationTest(ServerTestCase):
    def test_every_route_requires_the_shared_secret(self):
        self.assertEqual(request(self.base + "/health", token=None)[0], 401)
        self.assertEqual(request(self.base + "/health", token="wrong")[0], 401)
        for route in ("/check", "/detect", "/humanize"):
            with self.subTest(route=route):
                self.assertEqual(request(self.base + route, method="POST", token=None, payload={})[0], 401)

    def test_an_unknown_route_is_not_found(self):
        self.assertEqual(request(self.base + "/rewrite")[0], 404)
        self.assertEqual(request(self.base + "/admin", method="POST", payload={})[0], 404)


class ValidationTest(ServerTestCase):
    def test_malformed_json_is_refused(self):
        status, body = request(self.base + "/check", method="POST", raw=b"{not json")
        self.assertEqual((status, body["error"]), (400, "invalid_json"))

    def test_an_empty_body_is_refused(self):
        status, body = request(self.base + "/check", method="POST", raw=b"")
        self.assertEqual((status, body["error"]), (400, "empty_body"))

    def test_an_oversized_body_is_refused_before_it_is_parsed(self):
        oversized = json.dumps({"original": "x" * (2 * 1024 * 1024), "rewrite": "y"}).encode("utf-8")
        status, body = request(self.base + "/check", method="POST", raw=oversized)
        self.assertEqual((status, body["error"]), (413, "request_too_large"))
        self.assertEqual(self.detector.calls, [])

    def test_unknown_fields_are_refused(self):
        status, body = request(
            self.base + "/check", method="POST",
            payload={"original": "a", "rewrite": "b", "serviceUrl": "http://evil"},
        )
        self.assertEqual((status, body["error"]), (422, "invalid_request"))


class RemovedRewriterTest(ServerTestCase):
    def test_humanize_says_the_local_rewriter_is_gone(self):
        status, body = request(self.base + "/humanize", method="POST", payload={"requestId": "r", "text": "hello"})
        self.assertEqual(status, 410)
        self.assertEqual(body["error"], "humanizer_removed")
        self.assertIn("humanize_check", body["detail"])


class HealthTest(ServerTestCase):
    def test_health_describes_the_detector(self):
        status, body = request(self.base + "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["detectorState"], "ready")
        self.assertEqual(body["modelState"], "installed_not_loaded")
        self.assertIn("desklib", body["modelId"])

    def test_reading_health_never_loads_the_detector(self):
        request(self.base + "/health")
        self.assertFalse(self.detector.loaded)
        self.assertEqual(self.detector.calls, [])


class NotInstalledTest(ServerTestCase):
    detector_kwargs = {"installed": False}

    def test_health_says_not_installed_and_is_not_degraded(self):
        body = request(self.base + "/health")[1]
        self.assertEqual(body["modelState"], "not_installed")
        self.assertEqual(body["status"], "ok")


class LogHygieneTest(ServerTestCase):
    def test_no_line_of_user_text_reaches_stdout(self):
        request(self.base + "/check", method="POST",
                payload={"original": ACCEPTANCE_MARKDOWN, "rewrite": ACCEPTANCE_MARKDOWN + "\n\nMore."})
        request(self.base + "/detect", method="POST", payload={"texts": [ACCEPTANCE_MARKDOWN]})
        logs = self.stdout.getvalue()
        self.assertIn("check", logs)
        for fragment in ("Pivotal", "groundbreaking", "18.5%", "example.com", "npm run build", SECRET):
            with self.subTest(fragment=fragment):
                self.assertNotIn(fragment, logs)


class EntryPointTest(unittest.TestCase):
    def test_the_cli_imports_and_reports_its_version(self):
        from breadboard_humanizer.__main__ import main

        with redirect_stdout(io.StringIO()) as out:
            self.assertEqual(main(["breadboard_humanizer", "version"]), 0)
        self.assertTrue(out.getvalue().strip())
