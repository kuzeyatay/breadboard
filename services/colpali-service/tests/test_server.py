"""The loopback HTTP surface: authentication, validation, and the retrieval path.

The model is stubbed. Loading a gigabyte of weights to prove that `/search`
sorts by score would test PyTorch, not this service — and it would make the
suite unrunnable on any machine that has not done the 3.5 GB setup. What is
worth pinning here is everything around the model: that an unauthenticated
caller gets nothing, that a document id which is really a path is refused, that
a query against an index written by a different checkpoint fails loudly instead
of scoring across two incompatible spaces, and that pages come back ranked.
"""

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np

from breadboard_colpali import DEFAULT_BATCH_SIZE
from breadboard_colpali.embedder import Embedder, decode_page_image
from breadboard_colpali.index_store import IndexStore
from breadboard_colpali.server import _Handler

SECRET = "test-secret-value"
DOCUMENT = "doc_" + "0" * 32


class StubEmbedder:
    """Answers like the real one without owning a card."""

    def __init__(self, model_id="vidore/colSmol-500M"):
        self.model_id = model_id
        self.device = "cpu"
        self.dtype = "float32"
        self.loaded = False
        self.load_error = ""
        self.scored = []

    def probe(self):
        return {"torch": "2.6.0", "cuda": "12.4", "device": "cpu"}

    def embed_pages(self, images):
        return [np.full((4, 8), index + 1, dtype=np.float16) for index, _ in enumerate(images)]

    def score(self, query, page_vectors):
        self.scored.append(query)
        # Deliberately not monotonic in page order, so a handler that forgot to
        # sort would be caught rather than accidentally right.
        return [0.1, 0.9, 0.5][: len(page_vectors)]


def request(url, *, method="GET", token=SECRET, payload=None, readiness=False):
    body = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json", "Connection": "close"}
    if readiness:
        headers["X-Breadboard-Readiness"] = "1"
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    call = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(call, timeout=120) as response:  # noqa: S310 - loopback only
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        with error:
            return error.code, json.loads(error.read().decode("utf-8") or "{}")


def one_pixel_png_base64():
    # A real PNG, so decode_page_image is exercised rather than mocked out.
    import base64
    import io

    from PIL import Image

    buffer = io.BytesIO()
    Image.new("RGB", (4, 4), (255, 0, 0)).save(buffer, format="PNG")
    return base64.b64encode(buffer.getvalue()).decode("ascii")


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory()
        cls.embedder = StubEmbedder()
        handler = type(
            "_TestHandler",
            (_Handler,),
            {
                "secret": SECRET,
                "embedder": cls.embedder,
                "store": IndexStore(cls.directory.name),
            },
        )
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.httpd.daemon_threads = True
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.directory.cleanup()

    def test_every_route_requires_the_shared_secret(self):
        self.assertEqual(request(f"{self.base}/health", token=None)[0], 401)
        self.assertEqual(request(f"{self.base}/health", token="wrong")[0], 401)
        self.assertEqual(
            request(f"{self.base}/search", method="POST", token=None, payload={})[0], 401
        )
        self.assertEqual(
            request(f"{self.base}/index/{DOCUMENT}", method="DELETE", token=None)[0], 401
        )

    def test_startup_imports_do_not_load_the_numerical_stack(self):
        subprocess.run(
            [sys.executable, "-c",
             "import sys; from breadboard_colpali.server import serve; "
             "assert 'numpy' not in sys.modules and 'torch' not in sys.modules"],
            cwd=Path(__file__).resolve().parents[1], check=True, timeout=60,
        )

    def test_health_reports_the_model_without_loading_it(self):
        status, body = request(f"{self.base}/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["modelId"], "vidore/colSmol-500M")
        self.assertFalse(body["modelLoaded"])
        self.assertEqual(body["torchVersion"], "2.6.0")

    def test_native_readiness_does_not_import_torch_or_scan_indexes(self):
        with patch.object(self.embedder, "probe", wraps=self.embedder.probe) as torch_probe, \
                patch.object(IndexStore, "count", return_value=0) as count:
            self.assertEqual(request(f"{self.base}/health", token=None, readiness=True)[0], 401)
            status, body = request(f"{self.base}/health", readiness=True)
            self.assertEqual((status, body.get("service")), (200, "colpali"))
            torch_probe.assert_not_called()
            count.assert_not_called()
            self.assertEqual(request(f"{self.base}/health")[1]["torchVersion"], "2.6.0")
            torch_probe.assert_called_once()
            count.assert_called_once()

    def test_a_document_id_that_is_really_a_path_is_refused(self):
        status, body = request(
            f"{self.base}/search",
            method="POST",
            payload={"documentId": "../../etc/passwd", "query": "x"},
        )
        self.assertEqual(status, 422)
        self.assertEqual(body["error"], "invalid_request")

    def test_searching_a_document_that_was_never_indexed_says_so(self):
        status, body = request(
            f"{self.base}/search",
            method="POST",
            payload={"documentId": "doc_" + "f" * 32, "query": "anything"},
        )
        self.assertEqual(status, 404)
        self.assertEqual(body["error"], "not_indexed")

    def test_index_then_search_returns_pages_ranked_by_score(self):
        page = one_pixel_png_base64()
        status, body = request(
            f"{self.base}/index",
            method="POST",
            payload={
                "documentId": DOCUMENT,
                "pages": [
                    {"pageNumber": 1, "imageBase64": page},
                    {"pageNumber": 2, "imageBase64": page},
                    {"pageNumber": 3, "imageBase64": page},
                ],
            },
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["pages"], 3)
        self.assertEqual(body["dimensions"], 8)
        self.assertFalse(body["truncated"])

        status, body = request(
            f"{self.base}/search",
            method="POST",
            payload={"documentId": DOCUMENT, "query": "where is the chart", "topK": 2},
        )
        self.assertEqual(status, 200, body)
        # Stub scores are [0.1, 0.9, 0.5] for pages 1, 2, 3.
        self.assertEqual([entry["pageNumber"] for entry in body["pages"]], [2, 3])
        self.assertIn("where is the chart", self.embedder.scored)

    def test_an_index_from_another_checkpoint_is_refused_rather_than_scored(self):
        # Two checkpoints embed into different spaces. Scoring across them
        # returns numbers, which is worse than returning an error.
        store = IndexStore(self.directory.name)
        stale = "doc_" + "e" * 32
        store.write(stale, "vidore/colqwen2-v1.0", [1], [np.zeros((4, 8), dtype=np.float16)])
        status, body = request(
            f"{self.base}/search",
            method="POST",
            payload={"documentId": stale, "query": "x"},
        )
        self.assertEqual(status, 409)
        self.assertEqual(body["error"], "stale_index")

    def test_an_unknown_route_is_not_found(self):
        self.assertEqual(request(f"{self.base}/embeddings")[0], 404)

    def test_document_images_are_decoded_one_model_batch_at_a_time(self):
        import sys
        from contextlib import nullcontext

        count = DEFAULT_BATCH_SIZE * 2 + 1
        observations = []
        embedder = Embedder(idle_seconds=0)
        row = Mock()
        row.to.return_value.cpu.return_value.numpy.return_value = np.ones((2, 4))

        def process_images(images):
            observations.append((len(images), decode.call_count))
            return Mock(to=Mock(return_value={"rows": len(images)}))

        embedder._processor = Mock(process_images=process_images)
        embedder._model = Mock(side_effect=lambda rows: [row] * rows)
        with patch("breadboard_colpali.server.decode_page_image", wraps=decode_page_image) as decode, \
                patch.object(self.embedder, "embed_pages", embedder.embed_pages), \
                patch.dict(sys.modules, {"torch": Mock(no_grad=nullcontext)}):
            status, body = request(
                f"{self.base}/index", method="POST",
                payload={"documentId": "doc_" + "1234" * 8, "pages": [
                    {"pageNumber": i + 1, "imageBase64": one_pixel_png_base64()}
                    for i in range(count)
                ]},
            )
        self.assertEqual(status, 200, body)
        self.assertEqual(observations, [
            (DEFAULT_BATCH_SIZE, DEFAULT_BATCH_SIZE),
            (DEFAULT_BATCH_SIZE, 2 * DEFAULT_BATCH_SIZE),
            (1, count),
        ])

    def test_delete_while_embedding_does_not_restore_the_deleted_document(self):
        document = "doc_" + "b" * 32
        url = f"{self.base}/index"
        payload = {"documentId": document, "pages": [
            {"pageNumber": 1, "imageBase64": one_pixel_png_base64()},
        ]}
        self.assertEqual(request(url, method="POST", payload=payload)[0], 200)
        started = threading.Event()
        resume = threading.Event()
        embed = self.embedder.embed_pages

        def delayed_embed(images):
            started.set()
            if not resume.wait(10):
                raise TimeoutError("test embedding was never resumed")
            return embed(images)

        with (
            patch.object(self.embedder, "embed_pages", delayed_embed),
            patch("breadboard_colpali.server.decode_page_image", wraps=decode_page_image) as decode,
            ThreadPoolExecutor(1) as pool,
        ):
            indexing = pool.submit(request, url, method="POST", payload=payload)
            try:
                self.assertTrue(started.wait(10))
                self.assertEqual(request(f"{url}/{document}", method="DELETE"), (200, {"deleted": True}))
            finally:
                resume.set()
            self.assertEqual(indexing.result(), (409, {"error": "index_superseded"}))
            decode.assert_not_called()
        query = {"documentId": document, "query": "figure"}
        self.assertEqual(request(f"{self.base}/search", method="POST", payload=query)[0], 404)
        self.assertEqual(request(url, method="POST", payload=payload)[0], 200)
        self.assertEqual(request(f"{self.base}/search", method="POST", payload=query)[0], 200)

    def test_invalid_page_is_a_document_error_and_preserves_a_previous_index(self):
        document = "doc_" + "a" * 32
        store = IndexStore(self.directory.name)
        store.write(document, self.embedder.model_id, [1], [np.ones((2, 4), dtype=np.float16)])
        status, body = request(
            f"{self.base}/index", method="POST",
            payload={"documentId": document, "pages": [
                {"pageNumber": 1, "imageBase64": "aW52YWxpZCBpbWFnZQ=="}
            ]},
        )
        self.assertEqual(status, 422, body)
        self.assertEqual(body["error"], "invalid_page_image")
        self.assertEqual(store.read(document).page_numbers, [1])


class RuntimeStopTest(unittest.TestCase):
    def test_managed_service_exits_on_supervisor_stop_record(self):
        with tempfile.TemporaryDirectory() as home:
            with subprocess.Popen(
                [sys.executable, "-m", "breadboard_colpali", "serve", "--port", "0"],
                cwd=Path(__file__).resolve().parents[1],
                env={**os.environ, "BREADBOARD_RUNTIME_V2_ACTIVE": "true",
                     "BREADBOARD_COLPALI_HOME": home, "BREADBOARD_COLPALI_SECRET": SECRET},
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            ) as service, ThreadPoolExecutor(max_workers=1) as reader:
                try:
                    line = reader.submit(service.stdout.readline).result(timeout=30).decode()
                    self.assertIn("listening on 127.0.0.1:", line)
                    port = int(line.rsplit(":", 1)[1])
                    service.stdin.write(b'{"type":"stop",')
                    service.stdin.flush()
                    status, _ = request(f"http://127.0.0.1:{port}/health", readiness=True)
                    self.assertEqual(status, 200)
                    _, errors = service.communicate(b'"force":false}\n', timeout=8)
                    self.assertEqual(service.returncode, 0, errors)
                finally:
                    if service.poll() is None:
                        service.kill()
                        service.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
