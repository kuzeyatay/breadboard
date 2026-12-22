"""Build Swarmholler-compatible title/author indexes in a private staging folder."""

import csv
import gzip
import hashlib
import json
import sqlite3
import sys
import time
import urllib.request
from contextlib import closing
from http.client import HTTPException
from pathlib import Path

import duckdb

GUTENBERG = "https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv.gz"
SOURCES = json.loads(Path(__file__).with_name("swarmholler-sources.json").read_bytes())


class SecureRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not newurl.startswith("https://"):
            raise ValueError("Catalog downloads require HTTPS")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def download(url, target, digest=None):
    client = urllib.request.build_opener(SecureRedirect)
    for attempt in range(3):
        try:
            checksum = hashlib.sha256()
            with client.open(url, timeout=90) as response, target.open("wb") as out:
                while chunk := response.read(1024 * 1024):
                    if out.tell() + len(chunk) > (512 if digest else 32) * 1024**2:
                        raise ValueError("Oversized metadata download")
                    checksum.update(chunk)
                    out.write(chunk)
                if response.length:
                    raise OSError("Truncated metadata download")
            if digest and checksum.hexdigest() != digest:
                raise ValueError("Metadata checksum mismatch")
            return
        except (OSError, HTTPException):
            if attempt == 2:
                raise
            time.sleep(2**attempt)


def import_gutenberg(db, folder):
    feed = folder / "pg.csv.gz"
    download(GUTENBERG, feed)
    with gzip.open(feed, "rt", encoding="utf-8-sig", newline="") as stream:
        db.executemany(
            "INSERT INTO books(title,author,lang,source_id) VALUES(?,?,?,?)",
            ((r["Title"], r["Authors"], r["Language"], -int(r["Text#"]))
             for r in csv.DictReader(stream) if r["Type"] == "Text" and r["Text#"].isdigit()),
        )
    feed.unlink()
    if not db.total_changes:
        raise ValueError("The Gutenberg catalog was empty")


def build(folder, source, reader):
    # Keep only bibliographic fields. The two schemas also work with the
    # original Swarmholler databases that a person may have already built.
    primary = source == "zlib2"
    name, fts = ("swarmholler.db", "words") if primary else ("zlib3.db", "terms")
    columns = ("title, author, year, language, extension, zlibrary_id" if primary else
               "metadata.title, metadata.author, metadata.year, metadata.language, "
               "metadata.extension, metadata.zlibrary_id")
    manifest = SOURCES[source]
    with closing(sqlite3.connect(folder / name)) as db:
        db.executescript("""
            PRAGMA journal_mode=OFF;
            PRAGMA synchronous=OFF;
            PRAGMA cache_size=-131072;
            CREATE TABLE books(title TEXT, author TEXT, year TEXT, lang TEXT,
                               format TEXT, source_id INTEGER);
        """)
        if primary:
            import_gutenberg(db, folder)
        before = db.total_changes
        # Verify and consume one shard at a time to bound scratch space.
        for i, (filename, digest) in enumerate(manifest["files"].items(), 1):
            shard = folder / "metadata.parquet"
            download(f"https://huggingface.co/datasets/P1ayer-1/{manifest['dataset']}/"
                     f"resolve/{manifest['revision']}/{filename}", shard, digest)
            cursor = reader.execute(f"SELECT {columns} FROM read_parquet(?)", [str(shard)])
            while rows := cursor.fetchmany(10000):
                db.executemany("INSERT INTO books VALUES(?,?,?,?,?,?)", rows)
            db.commit()
            shard.unlink()
            print(f"{source} imported {i}/{len(manifest['files'])}", flush=True)
        if db.total_changes == before:
            raise ValueError("The archive catalog was empty")
        db.executescript(f"""
            CREATE VIRTUAL TABLE {fts} USING fts5(title,author,content='books',
                tokenize='unicode61 remove_diacritics 2',detail=column,columnsize=0);
            INSERT INTO {fts}({fts}) VALUES('rebuild');
            INSERT INTO {fts}({fts},rank) VALUES('integrity-check',1);
        """)
        if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
            raise ValueError("Invalid book index")


def main(folder):
    with closing(duckdb.connect(config={"threads": 2, "memory_limit": "512MB",
                                        "autoinstall_known_extensions": False,
                                        "autoload_known_extensions": False})) as reader:
        for source in ("zlib2", "zlib3"):
            build(folder, source, reader)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
