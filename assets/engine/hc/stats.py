"""Case-level statistical gates, sequential F-Race early stopping, noise calibration, and Thresholdout."""
from __future__ import annotations

import itertools
import json
import math
import random
import re
import statistics

_KV_LINE_RE = re.compile(r"^\s*([A-Za-z0-9_.:/-]{1,80})\s*[=:]\s*([-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?)\s*$")
_IGNORE_KEYS = frozenset({"score", "total", "overall", "mean", "median", "average", "baseline", "best", "target", "seconds", "elapsed"})


def parse_case_scores(text: str | None) -> dict[str, float]:
    """Extract per-case numeric scores from check stdout (JSONL rows or key=value lines)."""
    if not text:
        return {}
    out: dict[str, float] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("{") and line.endswith("}"):
            try:
                obj = json.loads(line)
                if isinstance(obj, dict):
                    cid = obj.get("case") or obj.get("case_id") or obj.get("id")
                    if isinstance(cid, str) and cid.strip():
                        val = obj.get("score")
                        if val is None and isinstance(obj.get("passed"), bool):
                            val = 1.0 if obj["passed"] else 0.0
                        if isinstance(val, (int, float)) and math.isfinite(float(val)):
                            out[cid.strip()] = float(val)
                            continue
            except (json.JSONDecodeError, ValueError, TypeError):
                # Fall through to key=value parsing for non-JSON lines.
                pass
        m = _KV_LINE_RE.match(line)
        if m:
            key = m.group(1)
            if key.lower() in _IGNORE_KEYS:
                continue
            try:
                val = float(m.group(2))
                if math.isfinite(val):
                    out[key] = val
            except ValueError:
                pass
    return out


def _paired_deltas(base_cases: dict[str, float], new_cases: dict[str, float], direction: str) -> list[float]:
    common = sorted(set(base_cases.keys()) & set(new_cases.keys()))
    sign = 1.0 if direction == "max" else -1.0
    return [(new_cases[k] - base_cases[k]) * sign for k in common]


def paired_bootstrap_test(
    base_cases: dict[str, float],
    new_cases: dict[str, float],
    direction: str,
    alpha: float = 0.05,
    n_resamples: int = 2000,
    seed: int = 1337,
) -> dict:
    """Paired case-level bootstrap CI test for positive improvement."""
    deltas = _paired_deltas(base_cases, new_cases, direction)
    n = len(deltas)
    if n < 2:
        return {"method": "bootstrap", "n": n, "sufficient": False, "significant": True, "mean_delta": 0.0, "ci_low": 0.0, "ci_high": 0.0, "p_value": 0.0}
    obs = sum(deltas) / n
    rng = random.Random(seed)
    means = []
    non_pos = 0
    for _ in range(n_resamples):
        m = sum(deltas[rng.randrange(n)] for _ in range(n)) / n
        means.append(m)
        if m <= 0.0:
            non_pos += 1
    means.sort()
    lo_idx = max(0, min(n_resamples - 1, math.floor((alpha / 2.0) * n_resamples)))
    hi_idx = max(0, min(n_resamples - 1, math.ceil((1.0 - alpha / 2.0) * n_resamples) - 1))
    ci_low = means[lo_idx]
    ci_high = means[hi_idx]
    p_value = (non_pos + 1) / (n_resamples + 1)
    significant = obs > 0.0 and ci_low > 0.0 and p_value <= alpha
    return {
        "method": "bootstrap",
        "n": n,
        "sufficient": True,
        "significant": significant,
        "mean_delta": round(obs, 6),
        "ci_low": round(ci_low, 6),
        "ci_high": round(ci_high, 6),
        "p_value": round(p_value, 6),
    }


def paired_permutation_test(
    base_cases: dict[str, float],
    new_cases: dict[str, float],
    direction: str,
    alpha: float = 0.05,
    n_perms: int = 2000,
    seed: int = 1337,
) -> dict:
    """Paired sign-flip permutation test (exact for n <= 12, Monte Carlo otherwise)."""
    deltas = _paired_deltas(base_cases, new_cases, direction)
    n = len(deltas)
    if n < 2:
        return {"method": "permutation", "n": n, "sufficient": False, "significant": True, "mean_delta": 0.0, "p_value": 0.0}
    obs = sum(deltas) / n
    if obs <= 0.0:
        return {"method": "permutation", "n": n, "sufficient": True, "significant": False, "mean_delta": round(obs, 6), "p_value": 1.0}
    if n <= 12:
        total = 1 << n
        ge = 0
        for signs in itertools.product((-1.0, 1.0), repeat=n):
            m = sum(s * d for s, d in zip(signs, deltas)) / n
            if m >= obs - 1e-12:
                ge += 1
        p_value = ge / total
    else:
        rng = random.Random(seed)
        ge = 0
        for _ in range(n_perms):
            m = sum((d if rng.getrandbits(1) else -d) for d in deltas) / n
            if m >= obs - 1e-12:
                ge += 1
        p_value = (ge + 1) / (n_perms + 1)
    return {
        "method": "permutation",
        "n": n,
        "sufficient": True,
        "significant": obs > 0.0 and p_value <= alpha,
        "mean_delta": round(obs, 6),
        "p_value": round(p_value, 6),
    }


def run_stat_test(method: str, base_text: str | None, new_text: str | None, direction: str, alpha: float = 0.05) -> dict:
    base_cases = parse_case_scores(base_text)
    new_cases = parse_case_scores(new_text)
    if method == "permutation":
        return paired_permutation_test(base_cases, new_cases, direction, alpha=alpha)
    return paired_bootstrap_test(base_cases, new_cases, direction, alpha=alpha)


def should_early_stop(run_scores: list[float], incumbent: float, direction: str, min_gain_val: float = 0.0) -> bool:
    """Sequential F-Race early stop: halt remaining repeats once candidate is clearly losing."""
    if len(run_scores) < 2:
        return False
    std = statistics.stdev(run_scores) if len(run_scores) >= 2 else 0.0
    mean = statistics.mean(run_scores)
    if direction == "max":
        return max(run_scores) < incumbent and (mean + 2.0 * std) < (incumbent + min_gain_val)
    return min(run_scores) > incumbent and (mean - 2.0 * std) > (incumbent - min_gain_val)


def auto_min_gain_from_samples(samples: list[float], existing: float = 0.0) -> float:
    """Calibrate minimum gain floor from empirical repeat standard deviation (2 * noise_std)."""
    if len(samples) < 2:
        return existing
    noise_std = statistics.stdev(samples)
    if not math.isfinite(noise_std) or noise_std <= 0.0:
        return existing
    return round(max(existing, 2.0 * noise_std), 6)


def _laplace(scale: float, rng: random.Random) -> float:
    if scale <= 0.0:
        return 0.0
    u = rng.uniform(-0.5, 0.5)
    sign = -1.0 if u < 0 else 1.0
    return -scale * sign * math.log(max(1e-12, 1.0 - 2.0 * abs(u)))


def thresholdout_release_stateful(
    dev_score: float,
    true_holdout: float,
    tol: float = 0.02,
    sigma: float = 0.01,
    noisy_threshold: float | None = None,
    seed: int | None = None,
) -> tuple[float, bool, float]:
    """Dwork et al. Thresholdout with persistent noisy threshold T_hat = tol + Lap(2*sigma),
    resampled ONLY when triggered. Returns (released_score, triggered, next_noisy_threshold)."""
    rng = random.Random(seed) if seed is not None else random.SystemRandom()
    t_hat = float(noisy_threshold) if noisy_threshold is not None else (float(tol) + _laplace(2.0 * sigma, rng))
    gamma = _laplace(4.0 * sigma, rng)
    if abs(dev_score - true_holdout) <= t_hat + gamma:
        return float(dev_score), False, t_hat
    xi = _laplace(sigma, rng)
    next_t_hat = float(tol) + _laplace(2.0 * sigma, rng)
    return round(float(true_holdout) + xi, 6), True, next_t_hat


def thresholdout_release(
    dev_score: float,
    true_holdout: float,
    tol: float = 0.02,
    sigma: float = 0.01,
    seed: int | None = None,
) -> tuple[float, bool]:
    """Single-shot wrapper around Thresholdout release."""
    released, triggered, _ = thresholdout_release_stateful(
        dev_score, true_holdout, tol=tol, sigma=sigma, noisy_threshold=None, seed=seed,
    )
    return released, triggered
