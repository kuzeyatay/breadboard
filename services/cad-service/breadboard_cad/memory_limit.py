"""Enforce a per-execution Windows commit limit before loading the CAD kernel."""
from __future__ import annotations

import sys

WORKER_MEMORY_BYTES = 2 * 1024**3
_job_handle = None
_service_job_handle = None


def own_service_children() -> None:
    """Keep probes and geometry workers inside the Windows service lifetime."""
    global _service_job_handle
    if sys.platform == "win32" and _service_job_handle is None:
        _service_job_handle = _attach_windows_job(limit_bytes=None)


def apply_worker_memory_limit(limit_bytes: int = WORKER_MEMORY_BYTES) -> None:
    """Fail closed on Windows; retain the job until this disposable worker exits.

    Nested jobs are supported on the Windows versions supported by Breadboard.
    The existing executor owns the independent wall-clock deadline. POSIX
    deployments retain their existing supervisor/container resource policy.
    """
    global _job_handle
    if sys.platform == "win32" and _job_handle is None:
        _job_handle = _attach_windows_job(limit_bytes)


def _attach_windows_job(limit_bytes: int | None) -> int:
    import ctypes
    from ctypes import wintypes

    class IoCounters(ctypes.Structure):
        _fields_ = [(name, ctypes.c_ulonglong) for name in (
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
        )]

    class BasicLimits(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_longlong),
            ("PerJobUserTimeLimit", ctypes.c_longlong),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    class ExtendedLimits(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", BasicLimits), ("IoInfo", IoCounters),
            ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    info = ExtendedLimits()
    # The handle is private to this process. Windows closes it on every exit.
    info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if limit_bytes is not None:
        info.BasicLimitInformation.LimitFlags |= 0x100 | 0x200  # PROCESS_MEMORY | JOB_MEMORY
        info.ProcessMemoryLimit = info.JobMemoryLimit = limit_bytes
    if not kernel.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)) or not kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess()):
        error = ctypes.get_last_error()
        kernel.CloseHandle(job)
        raise ctypes.WinError(error)
    return job
