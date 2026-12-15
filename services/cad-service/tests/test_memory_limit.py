"""Exercise the OS boundary with a small limit, without loading the CAD kernel."""
import os
from pathlib import Path
import subprocess
import sys
import unittest
import json
import tempfile
from unittest.mock import patch


@unittest.skipUnless(sys.platform == "win32", "Windows Job Object boundary")
class MemoryLimitTests(unittest.TestCase):
    def test_service_exit_reaps_a_worker_inside_its_own_memory_job(self):
        import ctypes
        from ctypes import wintypes

        worker = """
import os, time
from breadboard_cad.memory_limit import apply_worker_memory_limit
apply_worker_memory_limit(128 * 1024**2)
try:
    bytearray(256 * 1024**2)
except MemoryError:
    print(os.getpid(), flush=True)
else:
    raise AssertionError("Worker memory limit was lost inside the service job")
time.sleep(10)
"""
        service = """
import subprocess, sys
from breadboard_cad.memory_limit import own_service_children
own_service_children()
child = subprocess.Popen([sys.executable, "-c", sys.argv[1]], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
print(child.stdout.readline().decode().strip(), flush=True)
sys.stdin.readline()
"""
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        env = dict(os.environ, PYTHONPATH=str(Path(__file__).resolve().parents[1]))
        with subprocess.Popen([sys.executable, "-c", service, worker], env=env, text=True,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as parent:
            try:
                pid = int(parent.stdout.readline())
                handle = kernel.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
                self.assertTrue(handle)
                try:
                    self.assertEqual(kernel.WaitForSingleObject(handle, 0), 258)
                    parent.stdin.close()
                    self.assertEqual(parent.wait(timeout=5), 0)
                    self.assertEqual(kernel.WaitForSingleObject(handle, 2000), 0)
                finally:
                    kernel.CloseHandle(handle)
            finally:
                if parent.poll() is None:
                    parent.kill()

    def test_worker_refuses_execution_when_limit_cannot_be_established(self):
        from breadboard_cad.worker import main
        with tempfile.TemporaryDirectory() as directory:
            job, result = Path(directory)/"job.json", Path(directory)/"result.json"
            job.write_text(json.dumps({"source": "def build_model(params): return {}", "parameters": {}}))
            with patch("breadboard_cad.worker.apply_worker_memory_limit", side_effect=OSError("refused")), patch("breadboard_cad.worker.run_job") as execute:
                self.assertEqual(main(["worker", str(job), str(result)]), 0)
                execute.assert_not_called()
            self.assertEqual(json.loads(result.read_text())["failure"]["code"], "memory_limit_unavailable")

    def test_allocation_above_commit_limit_is_refused(self):
        script = """
from breadboard_cad.memory_limit import apply_worker_memory_limit
apply_worker_memory_limit(128 * 1024**2)
try:
    allocation = bytearray(256 * 1024**2)
except MemoryError:
    print('allocation refused')
else:
    raise AssertionError('Windows did not enforce the commit limit')
"""
        environment = dict(os.environ, PYTHONPATH=str(Path(__file__).resolve().parents[1]))
        result = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, timeout=15, env=environment)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("allocation refused", result.stdout)


if __name__ == "__main__":
    unittest.main()
