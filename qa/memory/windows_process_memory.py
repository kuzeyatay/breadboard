"""Windows working set and commit counters for offline service measurements."""

import ctypes


class ProcessMemory(ctypes.Structure):
    """PROCESS_MEMORY_COUNTERS_EX2, including private working set on supported Windows."""

    _fields_ = [
        ("cb", ctypes.c_uint32),
        ("faults", ctypes.c_uint32),
        ("peak_working_set", ctypes.c_size_t),
        ("working_set", ctypes.c_size_t),
        ("other", ctypes.c_size_t * 6),
        ("private_bytes", ctypes.c_size_t),
        ("private_working_set", ctypes.c_size_t),
        ("shared_commit", ctypes.c_uint64),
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
        "peakWorkingSetMiB": round(info.peak_working_set / 2**20, 1),
        "workingSetMiB": round(info.working_set / 2**20, 1),
        "privateMiB": round(info.private_working_set / 2**20, 1) or None,
    }
