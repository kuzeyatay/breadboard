"""Which Breadboard answers and Garden pages did the user copy into their handwritten notes?

Read-only. The handwritten notes (OCR text under each Garden's sources/) are
what the user chose to write down by hand, so any chat answer or generated page
that shares long word runs with them is an answer the user valued enough to
keep. Prints overlaps; no conversation text leaves the machine.

  python find_note_sources.py [--data <Breadboard Data dir>]
"""
import argparse
import collections
import glob
import os
import re
import sqlite3

parser = argparse.ArgumentParser()
parser.add_argument("--data", default=os.path.join(os.environ.get("APPDATA", ""), "breadboard-desktop", "Data"))
parser.add_argument("--run", type=int, default=7, help="shared run length in words")
args = parser.parse_args()
os.chdir(args.data)
BACKSLASH = chr(92)


def norm(text):
    return re.sub(r"[^a-z0-9 ]+", " ", text.lower())


def shingles(text, n=args.run):
    words = norm(text).split()
    return {" ".join(words[i:i + n]) for i in range(0, max(0, len(words) - n + 1))}


notes = {}
for path in glob.glob("quartz/content/*/sources/*.md"):
    text = open(path, encoding="utf-8", errors="replace").read()
    if 'source_mode: "handwritten-or-scanned"' not in text:
        continue
    start = text.find("## Page 1")
    text = text[start:] if start >= 0 else text
    text = re.sub(r"\[[^\]]{0,400}\]", " ", text)  # OCR stage directions
    notes[path.replace(BACKSLASH, "/").split("/")[2]] = shingles(text)
print("handwritten note sources:", {name: len(s) for name, s in notes.items()})

brain = sqlite3.connect("file:database/brain.db?mode=ro", uri=True)
chat_hits = collections.defaultdict(list)
for mid, cid, surface, created, content, meta in brain.execute(
    "select id, conversation_id, surface, created_at, content, metadata from conversation_messages "
    "where role='assistant' and length(content)>300"
):
    sh = shingles(content)
    for name, ns in notes.items():
        overlap = len(sh & ns)
        if overlap >= 4:
            model = re.search(r'"(?:model|answerModel)"\s*:\s*"([^"]+)"', meta or "")
            chat_hits[name].append((overlap, round(overlap / max(1, len(sh)), 2), mid, surface, created[:10], len(content.split()), model.group(1) if model else "?"))
for name, hits in chat_hits.items():
    hits.sort(reverse=True)
    print(f"\nCHAT ANSWERS sharing text with {name} notes: {len(hits)}")
    for hit in hits[:10]:
        print("  runs=%d share=%.2f id=%d %s %s %d words %s" % hit)

page_hits = collections.defaultdict(list)
for path in glob.glob("quartz/content/**/*.md", recursive=True):
    unix = path.replace(BACKSLASH, "/")
    if "/sources/" in unix:
        continue
    try:
        text = open(path, encoding="utf-8", errors="replace").read()
    except OSError:
        continue
    if len(text) < 400:
        continue
    sh = shingles(text)
    for name, ns in notes.items():
        overlap = len(sh & ns)
        if overlap >= 6:
            page_hits[name].append((overlap, round(overlap / max(1, len(sh)), 2), unix[15:120]))
for name, hits in page_hits.items():
    hits.sort(reverse=True)
    print(f"\nGARDEN PAGES sharing text with {name} notes: {len(hits)}")
    for hit in hits[:6]:
        print("  runs=%d share=%.2f %s" % hit)
