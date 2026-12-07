#!/usr/bin/env python3
"""Offline Hill Climb end-to-end demo: init -> discard -> keep -> holdout -> audit.

Runs in under 2 seconds inside an isolated temporary git repository with zero
API keys and no external dependencies.
"""

from __future__ import annotations

import contextlib
import io
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
ENGINE_DIR = REPO_ROOT / "assets" / "engine"
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import climb


def _run_git(cmd: list[str], cwd: Path) -> None:
    proc = subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"git command failed: {' '.join(cmd)}\n{proc.stderr}")


def _run_climb(argv: list[str]) -> str:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        try:
            climb.main(argv)
        except SystemExit as exc:
            if exc.code not in (0, None):
                raise RuntimeError(f"climb.py exited {exc.code}:\n{buf.getvalue()}") from exc
    return buf.getvalue().strip()


def main() -> None:
    t0 = time.monotonic()
    orig_cwd = Path.cwd()
    py = f"{sys.executable} -S"
    with tempfile.TemporaryDirectory(prefix="hillclimb-demo-") as tmp:
        work = Path(tmp)
        _run_git(["git", "init", "-q"], work)
        _run_git(["git", "config", "user.email", "demo@example.com"], work)
        _run_git(["git", "config", "user.name", "Hill Climb Demo"], work)

        (work / "parser.py").write_text(
            "def normalize_tag(raw: str) -> str:\n    return raw\n",
            encoding="utf-8",
        )
        (work / "eval_dev.py").write_text(
            "from parser import normalize_tag\n"
            "CASES = [('  Alpha ', 'alpha'), ('Beta', 'beta'), ('GAMMA  ', 'gamma')]\n"
            "passed = sum(normalize_tag(i) == e for i, e in CASES)\n"
            "print(f'{passed / len(CASES):.4f}')\n",
            encoding="utf-8",
        )
        (work / "eval_holdout.py").write_text(
            "from parser import normalize_tag\n"
            "CASES = [('  Delta\\t', 'delta'), ('  EPSILON ', 'epsilon'), ('zeta', 'zeta')]\n"
            "passed = sum(normalize_tag(i) == e for i, e in CASES)\n"
            "print(f'{passed / len(CASES):.4f}')\n",
            encoding="utf-8",
        )
        _run_git(["git", "add", "parser.py", "eval_dev.py", "eval_holdout.py"], work)
        _run_git(["git", "commit", "-q", "-m", "chore: initial baseline"], work)

        try:
            os.chdir(work)
            # 1. Initialize locked climb with visible dev check and blind holdout target
            init_out = _run_climb(
                [
                    "init",
                    "tag-norm",
                    "--goal",
                    "Normalize tags cleanly across visible dev and blind holdout cases",
                    "--check",
                    f"{py} eval_dev.py",
                    "--holdout",
                    f"{py} eval_holdout.py",
                    "--holdout-target",
                    "1.0",
                    "--direction",
                    "max",
                    "--target",
                    "1.0",
                    "--lock",
                    "eval_dev.py",
                    "--lock",
                    "eval_holdout.py",
                    "--here",
                ]
            )

            # 2. Try a regression -> climb.py discards and reverts automatically
            (work / "parser.py").write_text(
                "def normalize_tag(raw: str) -> str:\n    return raw.upper()\n",
                encoding="utf-8",
            )
            discard_out = _run_climb(["try", "Uppercase tags (regresses dev)"])
            assert "return raw\n" in (work / "parser.py").read_text(encoding="utf-8")

            # 3. Try the real fix -> climb.py keeps, commits, and reaches dev target
            (work / "parser.py").write_text(
                "def normalize_tag(raw: str) -> str:\n    return raw.strip().lower()\n",
                encoding="utf-8",
            )
            keep_out = _run_climb(["try", "Strip whitespace and lowercase tags"])

            # 4. Run blind holdout check and strict Move-37 generalization audit
            holdout_out = _run_climb(["holdout", "tag-norm"])
            audit_out = _run_climb(["audit", "tag-norm", "--strict"])
        finally:
            os.chdir(orig_cwd)

    elapsed = time.monotonic() - t0
    print(f"Hill Climb offline demo completed in {elapsed:.2f}s")
    print("[init]   ", init_out.splitlines()[0])
    print("[discard]", discard_out.splitlines()[0])
    print("[keep]   ", keep_out.splitlines()[0])
    print("[holdout]", holdout_out.splitlines()[0])
    print("[audit]  ", audit_out.splitlines()[-1])


if __name__ == "__main__":
    main()
