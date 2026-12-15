"""CLI entry point: ``python -m breadboard_humanizer serve``."""

from __future__ import annotations

import argparse
import os
import sys

from . import DEFAULT_IDLE_UNLOAD_SECONDS, SERVICE_VERSION


def _configure_offline_telemetry() -> None:
    """Nothing here phones home.

    Set before transformers is imported anywhere. `setdefault` rather than
    assignment so a developer debugging a download can still override them from
    the shell for one launch.
    """
    for name, value in (
        ("HF_HUB_DISABLE_TELEMETRY", "1"),
        ("DISABLE_TELEMETRY", "1"),
        ("TRANSFORMERS_NO_ADVISORY_WARNINGS", "1"),
        ("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1"),
    ):
        os.environ.setdefault(name, value)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        prog="breadboard_humanizer",
        description="Breadboard's local humanizer checks (AI-text detector and fact checks)",
    )
    subcommands = parser.add_subparsers(dest="command", required=True)

    serve_command = subcommands.add_parser("serve", help="Run the loopback humanizer service.")
    serve_command.add_argument("--host", default="127.0.0.1")
    serve_command.add_argument("--port", type=int, default=7735)
    serve_command.add_argument(
        "--model",
        default=None,
        help="Ignored. Kept so older launchers still start the service.",
    )
    serve_command.add_argument(
        "--revision",
        default=None,
        help="Ignored. Kept so older launchers still start the service.",
    )
    serve_command.add_argument(
        "--device",
        default=None,
        choices=["auto", "cuda", "cpu"],
        help="auto picks CUDA when it is there. cuda fails loudly when it is not.",
    )
    serve_command.add_argument(
        "--secret",
        default=None,
        help="Shared secret. Prefer BREADBOARD_HUMANIZER_SECRET so it stays out of process listings.",
    )
    serve_command.add_argument(
        "--preload",
        action="store_true",
        help="Ignored: the detector loads on first use.",
    )

    subcommands.add_parser("version", help="Print the service version.")
    subcommands.add_parser("install-detector", help="Download and verify the detector without loading it.")

    arguments = parser.parse_args(argv[1:])
    if arguments.command == "version":
        sys.stdout.write(SERVICE_VERSION + "\n")
        return 0

    _configure_offline_telemetry()
    if arguments.command == "install-detector":
        from .detector import install_detector

        try:
            install_detector()
        except Exception as error:
            print(f"[humanizer] detector install failed: {error}", file=sys.stderr)
            return 1
        return 0

    # The host binding is not configurable beyond loopback on purpose. There is
    # no authentication story here beyond a per-launch bearer, and a service
    # holding a language model has no business on a network interface.
    host = "127.0.0.1" if arguments.host != "127.0.0.1" else arguments.host

    secret = (arguments.secret or os.environ.get("BREADBOARD_HUMANIZER_SECRET", "")).strip()
    device = arguments.device or os.environ.get("BREADBOARD_HUMANIZER_DEVICE", "").strip() or "auto"
    if device not in {"auto", "cuda", "cpu"}:
        sys.stderr.write("[humanizer] unknown device '" + device + "'; using auto\n")
        device = "auto"

    raw_idle = os.environ.get("BREADBOARD_HUMANIZER_IDLE_UNLOAD_SECONDS", "").strip()
    try:
        idle_seconds = float(raw_idle) if raw_idle else DEFAULT_IDLE_UNLOAD_SECONDS
    except ValueError:
        idle_seconds = DEFAULT_IDLE_UNLOAD_SECONDS

    from .server import serve

    serve(host, arguments.port, secret, device, idle_seconds)
    return 0


if __name__ == "__main__":  # pragma: no cover - process entry point
    raise SystemExit(main(sys.argv))
