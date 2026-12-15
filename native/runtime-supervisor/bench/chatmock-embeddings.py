"""Windows-only import and local embedding benchmark for one isolated process.

Run each setting in a fresh embedded Python using -I -B. Pass the directory
containing the cached BGE-small v1.5 ONNX file. Append --concurrent for three
short requests during long batches. The matched driver uses --check-blas to
query the bundled NumPy DLL. No model download or chat data.
"""

import ctypes
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time


class MemoryStatus(ctypes.Structure):
    _fields_ = [
        ("length", ctypes.c_uint32),
        ("percent", ctypes.c_uint32),
        ("physical", ctypes.c_uint64),
        ("available_physical", ctypes.c_uint64),
        ("total", ctypes.c_uint64),
        ("available", ctypes.c_uint64),
        ("other", ctypes.c_uint64 * 3),
    ]


class ProcessMemory(ctypes.Structure):
    # PROCESS_MEMORY_COUNTERS_EX from psapi.h.
    _fields_ = [
        ("cb", ctypes.c_uint32),
        ("faults", ctypes.c_uint32),
        ("peak_working_set", ctypes.c_size_t),
        ("working_set", ctypes.c_size_t),
        ("other", ctypes.c_size_t * 6),
        ("private_bytes", ctypes.c_size_t),
    ]


def memory():
    info = ProcessMemory()
    info.cb = ctypes.sizeof(info)
    if not ctypes.windll.kernel32.K32GetProcessMemoryInfo(
        ctypes.c_void_p(-1), ctypes.byref(info), info.cb
    ):
        raise ctypes.WinError()
    return {
        "commitMiB": round(info.private_bytes / 2**20, 1),
        "workingSetMiB": round(info.working_set / 2**20, 1),
    }


def loaded_thread_counter(np):
    # Query the DLL NumPy actually imported. Loading another copy to inspect it
    # would create a new thread pool and contaminate all subsequent samples.
    get_handle = ctypes.windll.kernel32.GetModuleHandleW
    get_handle.argtypes = [ctypes.c_wchar_p]
    get_handle.restype = ctypes.c_void_p
    libs = Path(np.__file__).parent.parent / "numpy.libs"
    loaded = [
        (dll, handle)
        for dll in libs.glob("libscipy_openblas*.dll")
        if (handle := get_handle(str(dll)))
    ]
    if len(loaded) != 1:
        raise RuntimeError("Expected one loaded OpenBLAS DLL from bundled NumPy")
    dll, handle = loaded[0]
    counter = ctypes.CDLL(str(dll), handle=handle).scipy_openblas_get_num_threads64_
    counter.argtypes = []
    counter.restype = ctypes.c_int
    return counter


def run(model_dir, scratch, *, concurrent=False, check_blas=False):
    os.environ.update(HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1", HF_HOME=scratch)
    report = {"threads": os.environ.get("OPENBLAS_NUM_THREADS"), "initial": memory()}
    start = time.perf_counter()
    import numpy as np

    report["numpy"] = memory()
    from fastembed import TextEmbedding

    report["fastembed"] = memory()
    report["importMs"] = round(1000 * (time.perf_counter() - start), 1)
    if check_blas:
        thread_count = loaded_thread_counter(np)
        report["effectiveThreads"] = thread_count()
    texts = [
        (
            "The workspace has an engineering design review for the spring project. "
            "A tab may be visible on a second monitor while another appears in the main window. "
        ) * 10 + str(i)
        for i in range(8)
    ]
    start = time.perf_counter()
    model = TextEmbedding(
        model_name="BAAI/bge-small-en-v1.5",
        cache_dir=scratch,
        specific_model_path=str(model_dir),
        local_files_only=True,
    )
    report["loadMs"] = round(1000 * (time.perf_counter() - start), 1)

    def measure(inputs):
        start = time.perf_counter()
        vectors = list(model.embed(inputs, batch_size=2))
        elapsed = round(1000 * (time.perf_counter() - start), 1)
        output = np.stack(vectors)
        if output.shape != (len(inputs), 384):
            raise RuntimeError("Unexpected embedding dimensions")
        return elapsed, hashlib.sha256(output.tobytes()).hexdigest()

    query = ["How does a spreadsheet retain an unsaved edit?"]
    report["firstMs"], report["firstHash"] = measure(query)
    report["first"] = memory()
    batches = [measure(texts) for _ in range(3)]
    if len({digest for _, digest in batches}) != 1:
        raise RuntimeError("Repeated embeddings changed")
    report["batchMs"] = [duration for duration, _ in batches]
    report["batchHash"] = batches[0][1]
    report["final"] = memory()
    if concurrent:
        # Exercise the same shared object as ChatMock. Keep the original
        # serial timings and private bytes separate from this second phase.
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event

        started = Event()

        def background_batch():
            started.set()
            return measure(texts)

        report["concurrentQueryMs"] = []
        report["concurrentBatchMs"] = []
        with ThreadPoolExecutor(max_workers=1) as worker:
            for _ in range(3):
                started.clear()
                pending = worker.submit(background_batch)
                if not started.wait(timeout=5):
                    raise RuntimeError("The background request failed to start")
                time.sleep(0.05)
                if pending.done():
                    raise RuntimeError("The requests did not overlap")
                query_ms, query_hash = measure(query)
                batch_ms, batch_hash = pending.result()
                if query_hash != report["firstHash"] or batch_hash != report["batchHash"]:
                    raise RuntimeError("Concurrent embeddings changed")
                report["concurrentQueryMs"].append(query_ms)
                report["concurrentBatchMs"].append(batch_ms)
        report["afterConcurrent"] = memory()
    if check_blas and thread_count() != report["effectiveThreads"]:
        raise RuntimeError("OpenBLAS changed its thread count during inference")
    print(json.dumps(report))


if __name__ == "__main__":
    status = MemoryStatus()
    status.length = ctypes.sizeof(status)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        raise ctypes.WinError()
    if status.available < 6 * 2**30:
        raise SystemExit("Skipping benchmark under system commit pressure")
    model_dir = Path(sys.argv[1]).resolve()
    if not (model_dir / "model_optimized.onnx").is_file():
        raise SystemExit("Pass a local BGE-small-en-v1.5 snapshot directory")
    with tempfile.TemporaryDirectory() as scratch:
        run(model_dir, scratch, concurrent="--concurrent" in sys.argv[2:],
            check_blas="--check-blas" in sys.argv[2:])
