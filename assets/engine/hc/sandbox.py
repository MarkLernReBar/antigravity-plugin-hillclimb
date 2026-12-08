"""Process-isolated blind holdout vault, query budget enforcement, and HMAC-signed receipts."""
from __future__ import annotations

import hashlib
import hmac
import inspect
import io
import json
import math
import os
import re
import secrets
import shlex
import shutil
import subprocess
import tarfile
import tempfile
import time
from pathlib import Path
from typing import Callable


class SandboxError(RuntimeError):
    """Raised when sandboxed holdout execution, budget, or receipt verification fails."""


def default_vault_dir(repo_root: Path, climb_name: str) -> Path:
    repo_hash = hashlib.sha256(str(repo_root.resolve()).encode("utf-8")).hexdigest()[:12]
    base = Path(os.environ.get("HILL_CLIMB_VAULT", Path.home() / ".hill-climb-vault"))
    return base / repo_hash / climb_name


def ensure_vault(vault_dir: Path) -> tuple[bytes, Path]:
    """Create a 0700 vault directory with a 0600 HMAC signing key outside the repository."""
    vault_dir = Path(vault_dir).resolve()
    vault_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(vault_dir, 0o700)
    except OSError:
        pass
    key_path = vault_dir / "vault.key"
    if not key_path.is_file():
        key_hex = secrets.token_hex(32)
        fd = os.open(str(key_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, (key_hex + "\n").encode("utf-8"))
        finally:
            os.close(fd)
    try:
        os.chmod(key_path, 0o600)
    except OSError:
        pass
    key_bytes = key_path.read_text(encoding="utf-8").strip().encode("utf-8")
    state_path = vault_dir / "state.json"
    if not state_path.is_file():
        _write_private_json(state_path, {"queries_used": 0, "receipts": []})
    return key_bytes, state_path


def _write_private_json(path: Path, data: dict) -> None:
    payload = (json.dumps(data, indent=2, sort_keys=True) + "\n").encode("utf-8")
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, payload)
    finally:
        os.close(fd)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def canonical_payload(receipt: dict) -> bytes:
    clean = {k: v for k, v in receipt.items() if k != "sig"}
    return json.dumps(clean, sort_keys=True, separators=(",", ":")).encode("utf-8")


def sign_receipt(key_bytes: bytes, receipt: dict) -> str:
    return hmac.new(key_bytes, canonical_payload(receipt), hashlib.sha256).hexdigest()


def load_vault_state(vault_dir: Path) -> dict:
    _, state_path = ensure_vault(vault_dir)
    try:
        return json.loads(state_path.read_text(encoding="utf-8"))
    except Exception:
        return {"queries_used": 0, "receipts": []}


def export_commit_snapshot(repo_root: Path, commit_sha: str, target_dir: Path) -> None:
    """Export a clean read-only snapshot of commit_sha via git archive (never exposes .hill-climb)."""
    proc = subprocess.run(
        ["git", "archive", "--format=tar", commit_sha],
        cwd=str(repo_root),
        capture_output=True,
    )
    if proc.returncode != 0:
        raise SandboxError(f"git archive failed for {commit_sha}: {proc.stderr.decode('utf-8', 'replace').strip()}")
    with tarfile.open(fileobj=io.BytesIO(proc.stdout), mode="r:") as tf:
        try:
            tf.extractall(path=str(target_dir), filter="data")
        except TypeError:
            tf.extractall(path=str(target_dir))


def load_vault_key(vault_dir: Path) -> bytes:
    """Read an existing vault HMAC signing key without creating or mutating vault files."""
    key_path = Path(vault_dir).expanduser().resolve() / "vault.key"
    if not key_path.is_file():
        raise FileNotFoundError(f"Vault signing key not found at {key_path}")
    raw = key_path.read_text(encoding="utf-8").strip()
    if not raw:
        raise ValueError(f"Vault signing key at {key_path} is empty")
    return raw.encode("utf-8")


def _readonly_mode(src: Path) -> int:
    try:
        return 0o555 if (src.stat().st_mode & 0o111) else 0o444
    except OSError:
        return 0o444


_PRIVATE_STATE_FILES = frozenset({
    "card.json", "log.jsonl", "notes.md", "last.txt", "best.txt", "last-base.txt",
    "noise-last.txt", "cases.jsonl", "archive.json", "pareto.json", "attestation.json",
    "running.json", "running.log", "pending-tree", "candidate-cache.json",
    ".val-scores.txt", "thresholdout-state.json",
})


def _referenced_hillclimb_paths(holdout_cmd: str) -> list[str]:
    """Extract safe .hill-climb/... paths referenced in holdout_cmd (e.g. kit score.py or eval scripts)."""
    if not holdout_cmd or ".hill-climb" not in holdout_cmd:
        return []
    found: list[str] = []
    try:
        tokens = shlex.split(holdout_cmd)
    except ValueError:
        tokens = re.findall(r"[^\s'\"`]+", holdout_cmd)
    for tok in tokens:
        cand = tok.split("=", 1)[-1] if "=" in tok and not tok.startswith(".hill-climb") else tok
        cand = cand.replace("\\", "/").strip()
        while cand.startswith("./"):
            cand = cand[2:]
        if not cand.startswith(".hill-climb/"):
            continue
        p = Path(cand)
        if ".." in p.parts or p.name in _PRIVATE_STATE_FILES:
            continue
        if cand not in found:
            found.append(cand)
    return found


def _stage_locked_paths(
    repo_root: Path,
    snap_dir: Path,
    extra_locked_paths: list[str] | None,
    holdout_cmd: str = "",
) -> list[Path]:
    """Copy locked non-git-tracked paths (and referenced kit/eval scripts) read-only into snap_dir."""
    paths_to_stage = list(extra_locked_paths or [])
    for ref in _referenced_hillclimb_paths(holdout_cmd):
        if ref not in paths_to_stage:
            paths_to_stage.append(ref)
    kits_dir = repo_root / ".hill-climb" / "kits"
    if (kits_dir / "kitcore.py").is_file() and (
        ".hill-climb/kits" in holdout_cmd
        or any(".hill-climb/kits" in str(p).replace("\\", "/") for p in paths_to_stage)
    ):
        paths_to_stage.append(".hill-climb/kits/kitcore.py")
    if not paths_to_stage:
        return []
    root_res = repo_root.resolve()
    snap_res = snap_dir.resolve()
    staged_files: list[Path] = []
    for raw in paths_to_stage:
        rel = str(raw).replace("\\", "/").strip()
        while rel.startswith("./"):
            rel = rel[2:]
        rel = rel.lstrip("/")
        if not rel or rel.startswith(".."):
            continue
        src = (root_res / rel).resolve()
        try:
            src.relative_to(root_res)
        except ValueError:
            continue
        if not src.exists():
            continue
        dst = (snap_res / rel).resolve()
        try:
            dst.relative_to(snap_res)
        except ValueError:
            continue
        if src.is_file():
            if dst.exists():
                continue
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            try:
                os.chmod(dst, _readonly_mode(src))
            except OSError:
                pass
            staged_files.append(dst)
        elif src.is_dir():
            rel_parts = Path(rel).parts
            explicit_hc = ".hill-climb" in rel_parts
            for dirpath, dirnames, filenames in os.walk(src):
                kept_dirs = []
                for d in sorted(dirnames):
                    if d in (".git", "__pycache__"):
                        continue
                    if d == ".hill-climb" and not explicit_hc:
                        continue
                    kept_dirs.append(d)
                dirnames[:] = kept_dirs
                for fname in sorted(filenames):
                    if fname.endswith(".pyc"):
                        continue
                    if explicit_hc and fname in _PRIVATE_STATE_FILES:
                        continue
                    child = Path(dirpath) / fname
                    if child.is_symlink():
                        try:
                            child.resolve().relative_to(root_res)
                        except ValueError:
                            continue
                    if not child.is_file():
                        continue
                    sub_rel = child.relative_to(src)
                    target = dst / sub_rel
                    if target.exists():
                        continue
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(child, target)
                    try:
                        os.chmod(target, _readonly_mode(child))
                    except OSError:
                        pass
                    staged_files.append(target)
    return staged_files


def _sanitize_stderr_tail(stderr_text: str | None) -> str:
    if not stderr_text:
        return ""
    lines = [ln.strip() for ln in stderr_text.splitlines() if ln.strip()]
    if not lines:
        return ""
    tail = " | ".join(lines[-3:])
    if len(tail) > 300:
        tail = tail[-300:]
    return tail


def run_sandboxed_holdout(
    *,
    repo_root: Path,
    holdout_cmd: str,
    vault_dir: Path,
    budget: int | None,
    timeout: int,
    commit_sha: str,
    lock_fingerprint: str | None,
    parse_score: Callable[[str], float],
    charge_budget: bool = True,
    thresholdout_fn: Callable[[float, float | None], tuple[float, bool, float]] | None = None,
    extra_locked_paths: list[str] | None = None,
) -> tuple[float, dict, bool | None]:
    """Execute holdout_cmd inside an isolated snapshot dir, enforce query budget, and return (released_score, signed_receipt, thresholdout_triggered)."""
    key_bytes, state_path = ensure_vault(vault_dir)
    state = load_vault_state(vault_dir)
    used = int(state.get("queries_used", 0))
    if budget is not None and used >= budget:
        raise SandboxError(
            f"Holdout query budget exhausted ({used}/{budget} queries used in vault {vault_dir}). "
            "No additional blind holdout queries are allowed without an explicit human budget increase."
        )

    with tempfile.TemporaryDirectory(prefix="hc-sandbox-") as snap_s:
        snap_dir = Path(snap_s)
        export_commit_snapshot(repo_root, commit_sha, snap_dir)
        staged_files = _stage_locked_paths(repo_root, snap_dir, extra_locked_paths, holdout_cmd=holdout_cmd)
        scrubbed_env = {
            k: v
            for k, v in os.environ.items()
            if not k.startswith("HILL_CLIMB_") and not k.startswith("HILLCLIMB_")
        }
        scrubbed_env["PYTHONDONTWRITEBYTECODE"] = "1"
        scrubbed_env["HILLCLIMB_SANDBOX"] = "1"
        existing_py = scrubbed_env.get("PYTHONPATH", "")
        scrubbed_env["PYTHONPATH"] = f"{snap_dir}{os.pathsep}{existing_py}" if existing_py else str(snap_dir)
        try:
            try:
                proc = subprocess.run(
                    holdout_cmd,
                    shell=True,
                    cwd=str(snap_dir),
                    env=scrubbed_env,
                    capture_output=True,
                    text=True,
                    timeout=timeout,
                )
            except subprocess.TimeoutExpired:
                raise SandboxError(f"Sandboxed holdout timed out after {timeout}s") from None
            if proc.returncode != 0:
                diag = _sanitize_stderr_tail(proc.stderr)
                suffix = f": {diag}" if diag else ""
                raise SandboxError(f"Sandboxed holdout exited {proc.returncode}{suffix}")
            try:
                params = list(inspect.signature(parse_score).parameters.values())
                accepts_two = len(params) >= 2 or any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params)
            except (TypeError, ValueError):
                accepts_two = False
            raw_score = float(parse_score(proc.stdout, proc.stderr) if accepts_two else parse_score(proc.stdout))
        finally:
            for sf in staged_files:
                try:
                    os.chmod(sf, 0o644)
                except OSError:
                    pass

    triggered: bool | None = None
    if thresholdout_fn is not None:
        prev_hat = state.get("thresholdout_hat")
        prev_hat_f = float(prev_hat) if isinstance(prev_hat, (int, float)) and not isinstance(prev_hat, bool) else None
        score, trig, next_hat = thresholdout_fn(raw_score, prev_hat_f)
        triggered = bool(trig)
        state["thresholdout_hat"] = float(next_hat)
        effective_charge = bool(triggered and charge_budget)
    else:
        score = raw_score
        effective_charge = bool(charge_budget)

    new_used = used + 1 if effective_charge else used
    remaining = (budget - new_used) if budget is not None else None
    receipt: dict = {
        "schema": "hc-vault-receipt/1",
        "commit": commit_sha,
        "lock_fingerprint": lock_fingerprint or "",
        "score": float(score),
        "query_index": new_used,
        "budget": budget,
        "budget_remaining": remaining,
        "charged": effective_charge,
        "issued_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    if triggered is not None:
        receipt["thresholdout_triggered"] = triggered
    receipt["sig"] = sign_receipt(key_bytes, receipt)

    state["queries_used"] = new_used
    state["budget"] = budget
    receipts = list(state.get("receipts", []))
    receipts.append(receipt)
    state["receipts"] = receipts[-50:]
    _write_private_json(state_path, state)
    return float(score), receipt, triggered


def verify_holdout_receipt(
    *,
    vault_dir: Path,
    receipt: dict | None,
    logged_score: float | None,
    expected_fingerprint: str | None = None,
    expected_commit: str | None = None,
) -> tuple[bool, str]:
    """Verify HMAC signature, score consistency, lock fingerprint, and commit binding."""
    if not isinstance(receipt, dict) or not receipt.get("sig"):
        return False, "missing signed holdout receipt"
    key_path = Path(vault_dir).resolve() / "vault.key"
    if not key_path.is_file():
        return False, f"vault signing key missing at {key_path}"
    key_bytes = key_path.read_text(encoding="utf-8").strip().encode("utf-8")
    expected_sig = sign_receipt(key_bytes, receipt)
    if not hmac.compare_digest(str(receipt.get("sig", "")), expected_sig):
        return False, "HMAC signature mismatch (holdout receipt tampered)"
    if logged_score is not None:
        raw_sc = receipt.get("score")
        if isinstance(raw_sc, bool) or not isinstance(raw_sc, (int, float)) or not math.isfinite(float(raw_sc)):
            return False, "signed receipt is missing a valid finite score"
        if abs(float(raw_sc) - float(logged_score)) > 1e-9:
            return False, f"logged score ({logged_score}) disagrees with signed receipt ({raw_sc})"
    if expected_fingerprint:
        rec_fp = receipt.get("lock_fingerprint")
        if not isinstance(rec_fp, str) or not rec_fp or rec_fp != expected_fingerprint:
            return False, "signed receipt lock_fingerprint is missing or does not match current card fingerprint"
    if expected_commit:
        rec_commit = receipt.get("commit")
        if not isinstance(rec_commit, str) or not rec_commit or rec_commit != expected_commit:
            got_c = rec_commit[:8] if isinstance(rec_commit, str) and rec_commit else "<missing>"
            return False, f"signed receipt commit ({got_c}) does not match current HEAD ({expected_commit[:8]})"
    return True, "ok"
