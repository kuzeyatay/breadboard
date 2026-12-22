"""Device discovery for the desktop service before the first model is installed."""

from concurrent.futures import Future, ThreadPoolExecutor
from functools import lru_cache
import json
import logging
import os
from pathlib import Path
import subprocess
import sys

from .platform_detect import get_backend_type, is_amd_gpu_windows


def _empty_desktop_cache() -> bool:
    # Only the Windows source launcher uses a separate Python interpreter.
    # An installed model still follows the regular warm-start path.
    directory = os.environ.get("VOICEBOX_MODELS_DIR")
    if (
        sys.platform != "win32"
        or getattr(sys, "frozen", False)
        or os.environ.get("VOICEBOX_AUTOINSTALL") != "true"
        or not directory
    ):
        return False
    try:
        return not any(Path(directory).iterdir())
    except OSError:
        return False


DEFER_INFERENCE = _empty_desktop_cache()


def _inspect_device() -> dict:
    import torch

    backend_type = get_backend_type()
    has_cuda = torch.cuda.is_available()
    has_mps = hasattr(torch.backends, "mps") and torch.backends.mps.is_available()

    has_xpu = False
    xpu_name = None
    try:
        import intel_extension_for_pytorch as ipex  # noqa: F401 -- side-effect import enables XPU

        if hasattr(torch, "xpu") and torch.xpu.is_available():
            has_xpu = True
            try:
                xpu_name = torch.xpu.get_device_name(0)
            except Exception:
                xpu_name = "Intel GPU"
    except ImportError:
        pass

    has_directml = False
    directml_name = None
    try:
        import torch_directml

        if torch_directml.device_count() > 0:
            has_directml = True
            try:
                directml_name = torch_directml.device_name(0)
            except Exception:
                directml_name = "DirectML GPU"
    except ImportError:
        pass

    gpu_compat_warning = None
    if has_cuda:
        from ..backends.base import check_cuda_compatibility

        _compatible, gpu_compat_warning = check_cuda_compatibility()

    gpu_available = has_cuda or has_mps or has_xpu or has_directml or backend_type == "mlx"

    gpu_type = None
    if has_cuda:
        if hasattr(torch.version, "hip") and torch.version.hip:
            gpu_type = f"ROCm ({torch.cuda.get_device_name(0)})"
        else:
            gpu_type = f"CUDA ({torch.cuda.get_device_name(0)})"
    elif has_mps:
        gpu_type = "MPS (Apple Silicon)"
    elif backend_type == "mlx":
        gpu_type = "Metal (Apple Silicon via MLX)"
    elif has_xpu:
        gpu_type = f"XPU ({xpu_name})"
    elif has_directml:
        gpu_type = f"DirectML ({directml_name})"

    vram_used = None
    if has_cuda:
        vram_used = torch.cuda.memory_allocated() / 1024 / 1024
    elif has_xpu:
        try:
            vram_used = torch.xpu.memory_allocated() / 1024 / 1024
        except Exception:
            pass  # memory_allocated() may not be available on all IPEX versions

    default_variant = "cpu"
    if has_cuda:
        if hasattr(torch.version, "hip") and torch.version.hip:
            default_variant = "rocm"
        else:
            default_variant = "cuda"
    elif has_xpu:
        default_variant = "xpu"

    return dict(
        gpu_available=gpu_available,
        gpu_type=gpu_type,
        vram_used_mb=vram_used,
        backend_type=backend_type,
        backend_variant=os.environ.get("VOICEBOX_BACKEND_VARIANT", default_variant),
        supports_rocm=is_amd_gpu_windows(),
        gpu_compatibility_warning=gpu_compat_warning,
    )


def _idle_device() -> dict:
    # Keep the real device checks, including DirectML and CUDA compatibility.
    # A probe owns the CUDA libraries until it exits. No model is loaded here.
    # Paging in the Windows CUDA libraries on a cold disk can take over a
    # minute. Allow that import to finish rather than starting it a second
    # time in the long-lived process. The desktop startup limit is 30 minutes.
    result = subprocess.run(
        [sys.executable, "-B", "-m", "backend.utils.device_status"],
        cwd=Path(__file__).resolve().parents[2],
        capture_output=True, timeout=180, check=True,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    device = json.loads(result.stdout.splitlines()[-1])
    if not isinstance(device, dict) or set(device) != {
        "gpu_available", "gpu_type", "vram_used_mb", "backend_type",
        "backend_variant", "supports_rocm", "gpu_compatibility_warning",
    }:
        raise ValueError("Invalid device status")
    return device


@lru_cache(maxsize=1)
def start_device_probe() -> Future | None:
    """Run discovery alongside the API imports, once per startup."""
    if not DEFER_INFERENCE or "torch" in sys.modules:
        return None
    pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="voicebox-device")
    try:
        return pool.submit(_idle_device)
    finally:
        pool.shutdown(wait=False)


def device_status() -> dict:
    probe = start_device_probe()
    if probe is not None and "torch" not in sys.modules:
        try:
            return probe.result()
        except (OSError, ValueError, IndexError, subprocess.SubprocessError) as error:
            logging.getLogger(__name__).warning(
                "Device probe failed (%s), checking in the speech service", type(error).__name__
            )
    # Once inference starts, report this process's actual VRAM consumption.
    return _inspect_device()


if __name__ == "__main__":
    print(json.dumps(_inspect_device()))
