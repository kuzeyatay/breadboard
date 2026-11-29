"""Replay real session shapes against history policies and report effective input cost.

Reads only message roles, lengths and order from Hermes's state.db (never the
text). For every model call (one after each user message or tool result) the
cost is: cache read 0.1 x the history already sent + 1.25 x what is new. A
policy that rewrites history (masking, compaction) pays 1.25 x the rewritten
history once, because the provider cache no longer matches.

  python history_policy_sim.py <state.db> [--window-chars 760000]

Policies:
  base            compact at the window threshold only (today)
  mask T/K        when tool output older than the newest K chars of tool
                  output exceeds T chars, replace it with short placeholders
"""
import sqlite3
import sys

db = sys.argv[1]
WINDOW = 760_000  # 190k tokens x 4 chars: where compaction starts today
AFTER_COMPACTION = 150_000
PLACEHOLDER = 120
READ, WRITE = 0.1, 1.25

con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
rows = con.execute(
    "select session_id, role, length(coalesce(content,'')) + length(coalesce(tool_calls,'')) "
    "from messages order by session_id, timestamp, id"
).fetchall()
sessions = {}
for sid, role, size in rows:
    sessions.setdefault(sid, []).append((role, size))


def simulate(messages, mask_threshold=None, keep=60_000):
    history = []  # [role, size, masked]
    sent = 0  # chars of history the provider cache holds
    cost = 0.0
    events = 0
    for role, size in messages:
        history.append([role, size, False])
        if role not in ("user", "tool"):
            continue
        total = sum(item[1] for item in history)
        if mask_threshold is not None:
            tail = 0
            old = []
            for item in reversed(history):
                if item[0] != "tool" or item[2]:
                    continue
                if tail < keep:
                    tail += item[1]
                elif item[1] > PLACEHOLDER * 4:
                    old.append(item)
            if sum(item[1] for item in old) > mask_threshold:
                for item in old:
                    item[1], item[2] = PLACEHOLDER, True
                total = sum(item[1] for item in history)
                sent = 0  # the prefix changed: everything is written again
                events += 1
        if total > WINDOW:
            cost += total  # the summary call reads the whole history uncached
            history = [["summary", AFTER_COMPACTION, True]]
            total = AFTER_COMPACTION
            sent = 0
            events += 1
        cost += READ * sent + WRITE * (total - sent)
        sent = total
    return cost, events


policies = [("base", None, 0)] + [
    (f"mask {t // 1000}k/keep {k // 1000}k", t, k)
    for t, k in ((40_000, 40_000), (80_000, 60_000), (160_000, 60_000), (320_000, 100_000))
]
base_total = None
print(f"{len(sessions)} sessions, {len(rows)} messages")
for name, threshold, keep in policies:
    total = 0.0
    events = 0
    for messages in sessions.values():
        cost, n = simulate(messages, threshold, keep)
        total += cost
        events += n
    if base_total is None:
        base_total = total
    print(f"{name:26s} effective {total / 4e6:10.0f}M tokens  {100 * total / base_total:5.1f}% of base  rewrites {events}")
