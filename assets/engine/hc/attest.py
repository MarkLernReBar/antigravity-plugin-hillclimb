"""Cryptographic HMAC-SHA256 signed PR attestations (schema: hc-attest/1)."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import time
from pathlib import Path
from typing import Any

from hc import sandbox as hc_sandbox

ATTEST_SCHEMA = "hc-attest/1"


def _normalize_for_canonical(value: Any) -> Any:
    """Normalize whole-number floats to int so Python and JS canonical JSON match byte-for-byte."""
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, float):
        if value.is_integer():
            return int(value)
        return value
    if isinstance(value, dict):
        return {str(k): _normalize_for_canonical(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_normalize_for_canonical(v) for v in value]
    return value


def canonical_payload(doc: dict[str, Any]) -> str:
    unsigned = {k: v for k, v in doc.items() if k != "sig"}
    normalized = _normalize_for_canonical(unsigned)
    return json.dumps(normalized, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def resolve_signing_key(card: dict[str, Any], key_env: str = "HILLCLIMB_ATTEST_KEY") -> bytes:
    env_val = os.environ.get(key_env, "").strip()
    if env_val:
        return env_val.encode("utf-8")
    vault_dir = card.get("holdout_vault")
    if vault_dir:
        kp = Path(vault_dir) / "vault.key"
        if kp.is_file():
            return hc_sandbox.load_vault_key(Path(vault_dir))
    raise ValueError(f"Signing key missing: set {key_env} or configure --holdout-vault.")


def sign_attestation(payload: dict[str, Any], key: bytes) -> dict[str, Any]:
    doc = _normalize_for_canonical({k: v for k, v in payload.items() if k != "sig"})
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
