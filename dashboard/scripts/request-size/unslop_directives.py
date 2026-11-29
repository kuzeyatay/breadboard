"""Print the unslop directive forms as JSON: {"full", "compact", "fullWithProfile", "compactWithProfile"}.

Run with the chatmock venv, cwd=chatmock. argv[1] = a test tone profile (markdown
file). The profile forms are built from a temporary copy of the skill folder, so
the user's real unslop folder and any calibrated profile in it are untouched.
"""
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

from chatmock.council import unslop

real = unslop.skill_dir()
if real is None:
    sys.exit("unslop skill folder not found")
out = {}
with tempfile.TemporaryDirectory(prefix="unslop-ab-") as tmp:
    plain = Path(tmp) / "plain"
    shutil.copytree(real, plain, ignore=shutil.ignore_patterns(".git", "examples"))
    (plain / "references" / "style-profile.md").unlink(missing_ok=True)
    os.environ["UNSLOP_SKILL_DIR"] = str(plain)
    unslop.reset_directive_cache()
    out["full"] = unslop.unslop_directive(compact=False)
    out["compact"] = unslop.unslop_directive(compact=True)
    shutil.copyfile(sys.argv[1], plain / "references" / "style-profile.md")
    unslop.reset_directive_cache()
    out["fullWithProfile"] = unslop.unslop_directive(compact=False)
    out["compactWithProfile"] = unslop.unslop_directive(compact=True)
out["realProfileExists"] = (real / "references" / "style-profile.md").is_file()
json.dump(out, sys.stdout)
