"""Offline comparison of FastEmbed defaults and Breadboard's local session.

Use 'default' and 'local' in fresh processes for cold starts or 'paired' for
interleaved warm runs on the same host. Pass an existing BGE small ONNX
snapshot directory. Add --footprint on Windows with one arm per process to
measure memory after overlapping requests. No downloads or account required.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
from importlib.metadata import version
import json
import os
from pathlib import Path
import sys
import tempfile
import time


def load_model(factory, snapshot: Path, cache: str, arm: str):
    import numpy as np

    start = time.perf_counter()
    model = factory(
        model_name="BAAI/bge-small-en-v1.5",
        cache_dir=cache,
        specific_model_path=str(snapshot),
        local_files_only=True,
    )
    load_ms = 1000 * (time.perf_counter() - start)
    session = model.model.model.get_session_options()
    try:
        policy = session.get_session_config_entry("session.force_spinning_stop")
    except RuntimeError:
        policy = "unset"
    try:
        spinning = session.get_session_config_entry("session.intra_op.allow_spinning")
    except RuntimeError:
        spinning = "unset"
    if arm == "local" and (policy != "1" or spinning != "0"):
        raise RuntimeError("The installed FastEmbed did not apply the local session options")

    def embed(texts):
        start = time.perf_counter()
        vectors = np.stack(list(model.embed(texts, batch_size=2)))
        ms = 1000 * (time.perf_counter() - start)
        if vectors.shape != (len(texts), 384):
            raise RuntimeError("Wrong embedding shape")
        return {"elapsedMs": round(ms, 2), "sha256": hashlib.sha256(vectors.tobytes()).hexdigest()}

    return embed, {"arm": arm, "policy": policy, "spinning": spinning,
                   "threads": session.intra_op_num_threads, "loadMs": round(load_ms, 2),
                   "fastembed": version("fastembed"), "onnxruntime": version("onnxruntime"),
                   "queries": [], "batches": [], "concurrent": []}


def measure(factories, snapshot: Path, cache: str, rounds: int):
    models = [load_model(factory, snapshot, cache, arm) for arm, factory in factories.items()]
    query = ["How does a spreadsheet retain an unsaved edit?"]
    turns = [f"Session reading {i} " + "A local observation. " * 44 for i in range(16)]
    expected = {}

    def checked(item, name):
        if expected.setdefault(name, item["sha256"]) != item["sha256"]:
            raise RuntimeError(f"Different embeddings for {name}")
        return item

    with ThreadPoolExecutor(max_workers=1) as pool:
        def burst(embed, kind):
            start = time.process_time()
            if kind == "concurrent":
                pending = pool.submit(embed, turns)
                time.sleep(0.045)
                if pending.done():
                    raise RuntimeError("The requests did not overlap")
                item = {"query": checked(embed(query), "queries"),
                        "batch": checked(pending.result(), "batches")}
            else:
                item = checked(embed(query if kind == "queries" else turns), kind)
            # Include the time threads may continue running after the reply.
            time.sleep(0.16)
            item["cpuMs"] = round(1000 * (time.process_time() - start), 2)
            return item

        for embed, report in models:
            report["first"] = burst(embed, "queries")
            if len(models) > 1:
                burst(embed, "batches")
        for i in range(rounds):
            for j, kind in enumerate(("queries", "batches", "queries", "concurrent", "queries", "queries")):
                # Alternate within each pair so changing machine load affects both.
                for embed, report in (models if (i + j) % 2 == 0 else reversed(models)):
                    report[kind].append(burst(embed, kind))
    return [report for _, report in models]


def measure_footprint(factories, snapshot: Path, cache: str, rounds: int):
    """Run each arm in a fresh process so one arena cannot affect its peer."""
    import gc
    from threading import Barrier

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from windows_process_memory import memory

    (arm, factory), = factories.items()
    embed, report = load_model(factory, snapshot, cache, arm)
    samples = report["footprint"] = []
    report["loaded"] = memory()
    expected = {}

    def record(label, texts, overlap=False):
        start = time.process_time()
        if overlap:
            ready = Barrier(2)

            def run():
                ready.wait(timeout=15)
                return embed(texts)

            with ThreadPoolExecutor(max_workers=2) as pool:
                tasks = [pool.submit(run) for _ in range(2)]
                result, other = (task.result() for task in tasks)
            if result["sha256"] != other["sha256"]:
                raise RuntimeError("Concurrent embeddings disagree")
            result["otherMs"] = other["elapsedMs"]
        else:
            result = embed(texts)
        if expected.setdefault(label, result["sha256"]) != result["sha256"]:
            raise RuntimeError(f"Different embeddings for {label}")
        time.sleep(0.16)
        cpu = round(1000 * (time.process_time() - start), 2)
        samples.append({"kind": label, **result, "cpuMs": cpu, **memory()})

    prompt = ["How does Breadboard restore a sleeping tab?"]
    batch = [f"Reading {i}. " + "A local observation. " * 44 for i in range(16)]
    long = [f"Reading {i}. " + "A local observation. " * 126 for i in range(16)]
    record("prompt", prompt)
    record("batch", batch)
    record("batch", batch)
    record("long", long)
    record("long", long, overlap=True)
    gc.collect()
    report["afterOverlap"] = memory()
    for _ in range(rounds):
        record("prompt", prompt)
        record("batch", batch)
    report["settled"] = memory()
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("arm", choices=("default", "local", "paired"))
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--footprint", action="store_true")
    args = parser.parse_args()
    if args.footprint and (sys.platform != "win32" or args.arm == "paired"):
        parser.error("--footprint requires Windows and one arm per process")
    snapshot = args.snapshot.resolve(strict=True)
    if not (snapshot / "model_optimized.onnx").is_file():
        parser.error("Pass the local BGE-small-en-v1.5 snapshot directory")
    if args.rounds < 1:
        parser.error("--rounds must be positive")
    with tempfile.TemporaryDirectory() as scratch:
        os.environ.update(CODEX_HOME=scratch, HF_HOME=scratch, HF_HUB_OFFLINE="1",
                          HF_HUB_DISABLE_TELEMETRY="1")
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services" / "chatmock"))
        from chatmock.embeddings import _embedding_factory
        from fastembed import TextEmbedding

        factories = {"default": TextEmbedding, "local": _embedding_factory(TextEmbedding)}
        if args.arm != "paired":
            factories = {args.arm: factories[args.arm]}
        if args.footprint:
            print(json.dumps(measure_footprint(factories, snapshot, scratch, args.rounds)))
            return
        reports = measure(factories, snapshot, scratch, args.rounds)
        print(json.dumps(reports if args.arm == "paired" else reports[0]))


if __name__ == "__main__":
    main()
