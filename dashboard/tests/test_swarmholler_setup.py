"""Exercise the actual importer without contacting a catalog server."""
import gzip
import importlib.util
import sqlite3
import tempfile
import unittest
from contextlib import closing
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import duckdb

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "swarmholler-setup.py"
spec = importlib.util.spec_from_file_location("book_setup", SCRIPT)
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class BookSetupTests(unittest.TestCase):
    def test_import_metadata_and_build_searchable_indexes(self):
        def sample(url, path, digest=None):
            if url == setup.GUTENBERG:
                path.write_bytes(gzip.compress(
                    b"Text#,Type,Title,Authors,Language\n42,Text,Cafe Noir,Jane Doe,en\n"
                ))
                return
            self.assertTrue(url.startswith("https://huggingface.co/datasets/"))
            self.assertEqual(len(digest), 64)
            fields = "'Cafe Bleu' AS title,'Jane Doe' AS author,2020 AS year,'en' AS language,'pdf' AS extension,7 AS zlibrary_id"
            if "zlib3" in url:
                fields = "struct_pack(title := 'Cafe Rouge',author := 'Jane Doe',year := 2021," \
                         "language := 'en',extension := 'epub',zlibrary_id := 8) AS metadata"
            with closing(duckdb.connect()) as con:
                con.execute(f"COPY (SELECT {fields}) TO ? (FORMAT PARQUET)", [str(path)])

        # One real parquet per schema is sufficient for the fixture.
        sources = {key: {**setup.SOURCES[key], "files": dict(list(setup.SOURCES[key]["files"].items())[:1])}
                   for key in ("zlib2", "zlib3")}
        with tempfile.TemporaryDirectory() as tmp, patch.object(setup, "download", sample), \
                patch.object(setup, "SOURCES", sources):
            root = Path(tmp)
            setup.main(root)
            self.assertEqual(sorted(p.name for p in root.iterdir()), ["swarmholler.db", "zlib3.db"])
            for name, fts, expected in [("swarmholler.db", "words", [-42, 7]), ("zlib3.db", "terms", [8])]:
                with closing(sqlite3.connect(root / name)) as db:
                    matches = db.execute(f"SELECT source_id FROM books WHERE rowid IN "
                                         f"(SELECT rowid FROM {fts} WHERE {fts} MATCH 'Jane AND Cafe')")
                    self.assertEqual([row[0] for row in matches], expected)

    def test_rejects_bad_metadata_hash(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(setup.urllib.request, "build_opener") as client:
            response = BytesIO(b"wrong file")
            response.length = 0
            client.return_value.open.return_value = response
            with self.assertRaisesRegex(ValueError, "checksum"):
                setup.download("https://example.test/data", Path(tmp) / "data", "0" * 64)


if __name__ == "__main__":
    unittest.main()
