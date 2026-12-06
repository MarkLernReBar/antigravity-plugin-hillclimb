"""Cryptographic HMAC-SHA256 signed PR attestations (schema: hc-attest/1)."""
from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

from hc import sandbox as hc_sandbox

ATTEST_SCHEMA = "hc-attest/1"


def compute_content_tree_sha(
    repo_root: Path,
    exclude_paths: list[str] | None = None,
    ref: str = "HEAD",
) -> str:
    """Compute a deterministic git tree SHA for `ref` excluding specified repo-relative paths (e.g., the attestation file)."""
    root = Path(repo_root).resolve()
    with tempfile.TemporaryDirectory(prefix="hc-tree-") as td:
        env = {**os.environ, "GIT_INDEX_FILE": str(Path(td) / "index")}
        p_read = subprocess.run(
            ["git", "read-tree", ref],
            cwd=str(root),
            env=env,
            capture_output=True,
            text=True,
        )
        if p_read.returncode != 0:
            raise RuntimeError(f"git read-tree {ref} failed: {p_read.stderr.strip()}")
        for raw in exclude_paths or []:
            rel = str(raw).replace("\\", "/").strip()
            while rel.startswith("./"):
                rel = rel[2:]
            rel = rel.lstrip("/")
            if not rel or rel.startswith("..") or rel.startswith(".git/") or rel.startswith(".hill-climb/"):
                continue
            subprocess.run(
                ["git", "update-index", "--force-remove", "--", rel],
                cwd=str(root),
                env=env,
                capture_output=True,
                text=True,
            )
        p_write = subprocess.run(
            ["git", "write-tree"],
            cwd=str(root),
            env=env,
            capture_output=True,
            text=True,
        )
        if p_write.returncode != 0:
            raise RuntimeError(f"git write-tree failed: {p_write.stderr.strip()}")
        return p_write.stdout.strip()


def _format_js_number(val: int | float) -> str:
    """Serialize an int/float identically to ECMA-262 / Node JSON.stringify (RFC 8785)."""
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, int) and abs(val) <= 9007199254740991:
        return str(val)
    f = float(val)
    if not math.isfinite(f):
        raise ValueError(f"Non-finite number cannot be canonically signed: {val!r}")
    if f == 0.0:
        return "0"
    neg = f < 0
    s = repr(abs(f))
    if "e" in s or "E" in s:
        mant_s, exp_s = s.lower().split("e", 1)
        exp = int(exp_s)
    else:
        mant_s = s
        exp = 0
    if "." in mant_s:
        int_part, frac_part = mant_s.split(".", 1)
        digits = int_part + frac_part
        exp -= len(frac_part)
    else:
        digits = mant_s
    digits = digits.lstrip("0")
    if not digits:
        return "0"
    trimmed = digits.rstrip("0")
    exp += len(digits) - len(trimmed)
    digits = trimmed
    n = len(digits)
    # Value is int(digits) * 10**exp; decimal point position p = n + exp (scientific exponent k = p - 1)
    p = n + exp
    k = p - 1
    if 1 <= p <= 21:
        body = (digits + "0" * (p - n)) if n <= p else (digits[:p] + "." + digits[p:])
    elif -5 <= p <= 0:
        body = "0." + ("0" * (-p)) + digits
    else:
        mant = digits[0] if n == 1 else f"{digits[0]}.{digits[1:]}"
        sign_e = "+" if k >= 0 else "-"
        body = f"{mant}e{sign_e}{abs(k)}"
    return ("-" + body) if neg else body


def _canonical_json(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return _format_js_number(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(_canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        items = sorted(((str(k), v) for k, v in value.items()), key=lambda kv: kv[0])
        return "{" + ",".join(f"{json.dumps(k, ensure_ascii=False)}:{_canonical_json(v)}" for k, v in items) + "}"
    raise TypeError(f"Unsupported type in attestation payload: {type(value).__name__}")


def canonical_payload(doc: dict[str, Any]) -> str:
    unsigned = {k: v for k, v in doc.items() if k != "sig"}
    return _canonical_json(unsigned)


def resolve_signing_key(
    card: dict[str, Any],
    key_env: str = "HILLCLIMB_ATTEST_KEY",
    vault_dir: Path | None = None,
) -> bytes:
    env_val = os.environ.get(key_env, "").strip()
    if env_val:
        return env_val.encode("utf-8")
    vdir = vault_dir
    if vdir is None and card.get("holdout_vault"):
        vdir = Path(str(card["holdout_vault"])).expanduser().resolve()
    if vdir is not None and (vdir / "vault.key").is_file():
        return hc_sandbox.load_vault_key(vdir)
    raise ValueError(f"Signing key missing: set {key_env} or configure --holdout-vault.")


def sign_attestation(payload: dict[str, Any], key: bytes) -> dict[str, Any]:
    doc = {k: v for k, v in payload.items() if k != "sig"}
    doc["schema"] = ATTEST_SCHEMA
    if "issued_at" not in doc:
        doc["issued_at"] = int(time.time())
    body = canonical_payload(doc)
    sig = hmac.new(key, body.encode("utf-8"), hashlib.sha256).hexdigest()
    doc["sig"] = sig
    return doc


def verify_attestation_doc(doc: dict[str, Any], key: bytes) -> tuple[bool, str]:
    if not isinstance(doc, dict):
        return False, "attestation is not a JSON object"
    if doc.get("schema") != ATTEST_SCHEMA:
        return False, f"unexpected schema: {doc.get('schema')!r}"
    sig = doc.get("sig")
    if not isinstance(sig, str) or len(sig) != 64:
        return False, "missing or malformed HMAC signature"
    expected = hmac.new(key, canonical_payload(doc).encode("utf-8"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(sig, expected):
        return False, "HMAC signature mismatch (attestation tampered or wrong key)"
    return True, "ok"
