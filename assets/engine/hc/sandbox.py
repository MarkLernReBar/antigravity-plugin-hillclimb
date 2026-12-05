"""Process-isolated blind holdout vault, query budget enforcement, and HMAC-signed receipts."""
from __future__ import annotations

import hashlib
import hmac
import io
import json
import os
import secrets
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
) -> tuple[float, dict]:
    """Execute holdout_cmd inside an isolated snapshot dir, enforce query budget, and return (score, signed_receipt)."""
    key_bytes, state_path = ensure_vault(vault_dir)
    state = load_vault_state(vault_dir)
    used = int(state.get("queries_used", 0))
    if budget is not None and charge_budget and used >= budget:
        raise SandboxError(
            f"Holdout query budget exhausted ({used}/{budget} queries used in vault {vault_dir}). "
            "No additional blind holdout queries are allowed without an explicit human budget increase."
        )

    with tempfile.TemporaryDirectory(prefix="hc-sandbox-") as snap_s:
        snap_dir = Path(snap_s)
        export_commit_snapshot(repo_root, commit_sha, snap_dir)
        scrubbed_env = {
            k: v
            for k, v in os.environ.items()
            if not k.startswith("HILL_CLIMB_") and not k.startswith("HILLCLIMB_")
        }
        scrubbed_env["PYTHONDONTWRITEBYTECODE"] = "1"
        scrubbed_env["HILLCLIMB_SANDBOX"] = "1"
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
            raise SandboxError(f"Sandboxed holdout exited {proc.returncode}")
        score = float(parse_score(proc.stdout))

    new_used = used + 1 if charge_budget else used
    remaining = (budget - new_used) if budget is not None else None
    receipt: dict = {
        "schema": "hc-vault-receipt/1",
        "commit": commit_sha,
        "lock_fingerprint": lock_fingerprint or "",
        "score": score,
        "query_index": new_used,
        "budget": budget,
        "budget_remaining": remaining,
        "charged": bool(charge_budget),
        "issued_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    receipt["sig"] = sign_receipt(key_bytes, receipt)

    state["queries_used"] = new_used
    state["budget"] = budget
    receipts = list(state.get("receipts", []))
    receipts.append(receipt)
    state["receipts"] = receipts[-50:]
    _write_private_json(state_path, state)
    return score, receipt


def record_vault_receipt(
    *,
    vault_dir: Path,
    budget: int | None,
    commit_sha: str,
    lock_fingerprint: str | None,
    score: float,
    charge_budget: bool,
) -> dict:
    """Sign and record a vault receipt (used by Thresholdout to charge budget only when triggered)."""
    key_bytes, state_path = ensure_vault(vault_dir)
    state = load_vault_state(vault_dir)
    used = int(state.get("queries_used", 0))
    if budget is not None and charge_budget and used >= budget:
        raise SandboxError(f"Holdout query budget exhausted ({used}/{budget} queries used in vault {vault_dir}).")
    new_used = used + 1 if charge_budget else used
    remaining = (budget - new_used) if budget is not None else None
    receipt: dict = {
        "schema": "hc-vault-receipt/1",
        "commit": commit_sha,
        "lock_fingerprint": lock_fingerprint or "",
        "score": float(score),
        "query_index": new_used,
        "budget": budget,
        "budget_remaining": remaining,
        "charged": bool(charge_budget),
        "issued_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    receipt["sig"] = sign_receipt(key_bytes, receipt)
    state["queries_used"] = new_used
    state["budget"] = budget
    receipts = list(state.get("receipts", []))
    receipts.append(receipt)
    state["receipts"] = receipts[-50:]
    _write_private_json(state_path, state)
    return receipt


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
    if logged_score is not None and isinstance(receipt.get("score"), (int, float)):
        if abs(float(receipt["score"]) - float(logged_score)) > 1e-9:
            return False, f"logged score ({logged_score}) disagrees with signed receipt ({receipt['score']})"
    if expected_fingerprint and receipt.get("lock_fingerprint") and receipt.get("lock_fingerprint") != expected_fingerprint:
        return False, "signed receipt lock_fingerprint does not match current card fingerprint"
    if expected_commit and receipt.get("commit") and receipt.get("commit") != expected_commit:
        return False, f"signed receipt commit ({receipt['commit'][:8]}) does not match current HEAD ({expected_commit[:8]})"
    return True, "ok"
