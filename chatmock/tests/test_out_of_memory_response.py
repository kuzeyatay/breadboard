"""A request that hits Windows' commit limit must answer in words, not Flask's HTML 500."""
import unittest
from unittest import mock

from chatmock.app import create_app


class OutOfMemoryResponseTest(unittest.TestCase):
    def test_memory_error_is_a_503_with_a_sentence(self):
        client = create_app().test_client()
        with mock.patch("werkzeug.wrappers.request.Request.get_data", side_effect=MemoryError()):
            response = client.post("/v1/chat/completions", json={"model": "x", "messages": []})
        self.assertEqual(response.status_code, 503)
        body = response.get_json()
        self.assertEqual(body["error"]["code"], "out_of_memory")
        self.assertIn("ran out of memory", body["error"]["message"])


if __name__ == "__main__":
    unittest.main()
