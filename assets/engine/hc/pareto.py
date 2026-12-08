"""Multi-objective Pareto dominance, exact hypervolume (HSO), and frontier management."""
from __future__ import annotations

import json
import math
import os
import re
import time
from pathlib import Path
from typing import Any

_PARETO_FILE = "pareto.json"
_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_KV_RE = re.compile(r"(?:^|[\s,;])([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*([-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?)")
_EPS = 1e-12


def parse_objectives_spec(spec: str) -> list[dict[str, str]]:
    """Parse 'accuracy:max,latency_ms:min' into validated objective specs."""
    if not spec or not spec.strip():
        raise ValueError("--objectives cannot be empty")
    objectives: list[dict[str, str]] = []
    seen: set[str] = set()
    for raw in spec.split(","):
        part = raw.strip()
        if not part:
            continue
        if ":" not in part:
            raise ValueError(f"Invalid objective {part!r}; expected '<name>:max' or '<name>:min'")
        name, direction = [x.strip() for x in part.split(":", 1)]
        if not name or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.-]*", name):
            raise ValueError(f"Invalid objective name: {name!r}")
        if direction not in ("max", "min"):
            raise ValueError(f"Invalid objective direction for {name!r}: {direction!r} (expected 'max' or 'min')")
        if name in seen:
            raise ValueError(f"Duplicate objective name: {name!r}")
        seen.add(name)
        objectives.append({"name": name, "direction": direction})
    if len(objectives) < 2:
        raise ValueError("--objectives requires at least 2 objectives (e.g. accuracy:max,latency_ms:min)")
    return objectives


def parse_objective_values(stdout_text: str, objectives: list[dict[str, str]]) -> dict[str, float]:
    """Extract all objective values from JSON object line(s) or key=value lines in stdout."""
    names = [o["name"] for o in objectives]
    clean_text = _ANSI_RE.sub("", stdout_text or "")
    lines = [ln.strip() for ln in clean_text.splitlines() if ln.strip()]
    # 1. Prefer the last JSON object line containing all objectives.
    for ln in reversed(lines):
        if ln.startswith("{") and ln.endswith("}"):
            try:
                obj = json.loads(ln)
            except ValueError:
                continue
            if isinstance(obj, dict) and all(name in obj for name in names):
                values: dict[str, float] = {}
                valid = True
                for name in names:
                    raw_v = obj[name]
                    if isinstance(raw_v, bool) or not isinstance(raw_v, (int, float)):
                        valid = False
                        break
                    val = float(raw_v)
                    if not math.isfinite(val):
                        valid = False
                        break
                    values[name] = val
                if valid:
                    return values
    # 2. Fall back to key=value / key: value extraction across lines (last wins).
    found: dict[str, float] = {}
    for ln in lines:
        if ln.startswith("{") and ln.endswith("}"):
            try:
                obj = json.loads(ln)
                if isinstance(obj, dict):
                    for name in names:
                        raw_v = obj.get(name)
                        if not isinstance(raw_v, bool) and isinstance(raw_v, (int, float)) and math.isfinite(float(raw_v)):
                            found[name] = float(raw_v)
                    continue
            except ValueError:
                pass
        for key, num_s in _KV_RE.findall(ln):
            if key in names:
                val = float(num_s)
                if math.isfinite(val):
                    found[key] = val
    missing = [name for name in names if name not in found]
    if missing:
        raise ValueError(f"Check output missing required objective(s): {', '.join(missing)}")
    return {name: found[name] for name in names}


def _to_max_coords(values: dict[str, float], objectives: list[dict[str, str]]) -> list[float]:
    return [float(values[o["name"]]) if o["direction"] == "max" else -float(values[o["name"]]) for o in objectives]


def dominates(a: dict[str, float], b: dict[str, float], objectives: list[dict[str, str]]) -> bool:
    """Return True iff vector a Pareto-dominates vector b."""
    ua = _to_max_coords(a, objectives)
    ub = _to_max_coords(b, objectives)
    strictly_better = False
    for xa, xb in zip(ua, ub):
        if xa < xb - _EPS:
            return False
        if xa > xb + _EPS:
            strictly_better = True
    return strictly_better


def vectors_equal(a: dict[str, float], b: dict[str, float], objectives: list[dict[str, str]]) -> bool:
    for o in objectives:
        if abs(float(a[o["name"]]) - float(b[o["name"]])) > _EPS:
            return False
    return True


def _prune_dominated_coords(points: list[tuple[float, ...]]) -> list[tuple[float, ...]]:
    """Filter maximization-space points to the non-dominated set."""
    uniq = sorted(set(points), reverse=True)
    nd: list[tuple[float, ...]] = []
    for p in uniq:
        is_dom = False
        for q in nd:
            if all(qi >= pi - _EPS for qi, pi in zip(q, p)):
                is_dom = True
                break
        if not is_dom:
            nd = [q for q in nd if not all(pi >= qi - _EPS for pi, qi in zip(p, q))]
            nd.append(p)
    return nd


def _hv_recursive(points: list[tuple[float, ...]], ref: tuple[float, ...]) -> float:
    """Exact Hypervolume by Slicing Objectives (HSO) in maximization coordinates."""
    # Filter to points strictly dominating ref on every axis.
    valid = [p for p in points if all(pi > ri + _EPS for pi, ri in zip(p, ref))]
    if not valid:
        return 0.0
    dim = len(ref)
    if dim == 1:
        return max(p[0] - ref[0] for p in valid)
    if dim == 2:
        # Sort by x descending; sweep y upward.
        pts = sorted(valid, key=lambda p: (-p[0], -p[1]))
        area = 0.0
        best_y = ref[1]
        for x, y in pts:
            if y > best_y + _EPS:
                area += (x - ref[0]) * (y - best_y)
                best_y = y
        return area
    # Sort descending by last coordinate, slice along last axis.
    pts = sorted(valid, key=lambda p: p[-1], reverse=True)
    sub_ref = ref[:-1]
    vol = 0.0
    active: list[tuple[float, ...]] = []
    for idx, p in enumerate(pts):
        active.append(p[:-1])
        next_z = pts[idx + 1][-1] if idx + 1 < len(pts) else ref[-1]
        dz = p[-1] - next_z
        if dz > _EPS:
            nd_active = _prune_dominated_coords(active)
            vol += dz * _hv_recursive(nd_active, sub_ref)
    return vol


def default_reference_and_scales(
    baseline: dict[str, float],
    objectives: list[dict[str, str]],
) -> tuple[dict[str, float], dict[str, float]]:
    """Compute generous initial reference point strictly dominated by baseline, plus unit scales."""
    ref: dict[str, float] = {}
    scales: dict[str, float] = {}
    for o in objectives:
        name = o["name"]
        b = float(baseline[name])
        scale = max(abs(b), 1.0)
        scales[name] = scale
        if o["direction"] == "max":
            ref[name] = b - max(abs(b) * 1.0, 1.0)
        else:
            ref[name] = b + max(abs(b) * 2.0, 10.0)
    return ref, scales


def ensure_reference_covers(
    reference: dict[str, float],
    scales: dict[str, float],
    values_list: list[dict[str, float]],
    objectives: list[dict[str, str]],
) -> dict[str, float]:
    """Expand reference point monotonically so every non-dominated point lies strictly inside the box."""
    updated = dict(reference)
    for o in objectives:
        name = o["name"]
        margin = max(float(scales.get(name, 1.0)) * 0.25, 1.0)
        vals = [float(v[name]) for v in values_list]
        if o["direction"] == "max":
            lo = min(vals)
            if lo <= updated[name] + _EPS:
                updated[name] = lo - margin
        else:
            hi = max(vals)
            if hi >= updated[name] - _EPS:
                updated[name] = hi + margin
    return updated


def compute_hypervolume(
    frontier_values: list[dict[str, float]],
    reference: dict[str, float],
    scales: dict[str, float],
    objectives: list[dict[str, str]],
) -> float:
    """Compute exact normalized hypervolume of frontier_values relative to reference."""
    if not frontier_values:
        return 0.0
    ref_coords = tuple(
        (float(reference[o["name"]]) if o["direction"] == "max" else -float(reference[o["name"]]))
        / max(float(scales.get(o["name"], 1.0)), _EPS)
        for o in objectives
    )
    pts = [
        tuple(
            (float(v[o["name"]]) if o["direction"] == "max" else -float(v[o["name"]]))
            / max(float(scales.get(o["name"], 1.0)), _EPS)
            for o in objectives
        )
        for v in frontier_values
    ]
    nd = _prune_dominated_coords(pts)
    return round(_hv_recursive(nd, ref_coords), 8)


def init_pareto_state(
    objectives: list[dict[str, str]],
    baseline_values: dict[str, float],
    commit: str,
    tree: str,
    idea: str = "baseline",
) -> dict[str, Any]:
    ref, scales = default_reference_and_scales(baseline_values, objectives)
    hv = compute_hypervolume([baseline_values], ref, scales, objectives)
    return {
        "objectives": objectives,
        "reference": ref,
        "scales": scales,
        "hypervolume": hv,
        "frontier": [
            {
                "step": 0,
                "commit": commit,
                "tree": tree,
                "idea": idea,
                "values": baseline_values,
                "recorded_at": time.time(),
            }
        ],
        "updated_at": time.time(),
    }


def evaluate_candidate(
    state: dict[str, Any],
    cand_values: dict[str, float],
    step: int,
    idea: str,
) -> dict[str, Any]:
    """Check whether cand_values expands the Pareto frontier and increases hypervolume."""
    objectives = state["objectives"]
    frontier = list(state.get("frontier") or [])
    existing_vals = [pt["values"] for pt in frontier]
    for pt in frontier:
        if dominates(pt["values"], cand_values, objectives):
            return {
                "accepted": False,
                "reason": f"dominated by step {pt['step']}",
                "old_hv": float(state["hypervolume"]),
                "new_hv": float(state["hypervolume"]),
                "state": state,
            }
        if vectors_equal(pt["values"], cand_values, objectives):
            return {
                "accepted": False,
                "reason": f"duplicate of frontier step {pt['step']}",
                "old_hv": float(state["hypervolume"]),
                "new_hv": float(state["hypervolume"]),
                "state": state,
            }
    # Non-dominated candidate: remove any frontier points newly dominated by cand_values.
    kept_frontier = [pt for pt in frontier if not dominates(cand_values, pt["values"], objectives)]
    pruned = len(frontier) - len(kept_frontier)
    new_entry = {
        "step": int(step),
        "commit": None,
        "tree": None,
        "idea": idea,
        "values": cand_values,
        "recorded_at": time.time(),
    }
    next_frontier = kept_frontier + [new_entry]
    scales = state.get("scales") or {o["name"]: 1.0 for o in objectives}
    # Keep reference point immutable after init so out-of-box objective blowups cannot inflate hypervolume.
    fixed_ref = state["reference"]
    old_hv_eff = compute_hypervolume(existing_vals, fixed_ref, scales, objectives)
    new_hv_eff = compute_hypervolume([pt["values"] for pt in next_frontier], fixed_ref, scales, objectives)
    if new_hv_eff <= old_hv_eff + _EPS:
        return {
            "accepted": False,
            "reason": "no hypervolume gain within fixed reference box",
            "old_hv": old_hv_eff,
            "new_hv": new_hv_eff,
            "state": state,
        }
    new_state = {
        **state,
        "reference": fixed_ref,
        "hypervolume": new_hv_eff,
        "frontier": next_frontier,
        "updated_at": time.time(),
    }
    return {
        "accepted": True,
        "reason": f"expanded frontier (+{new_hv_eff - old_hv_eff:.4f} HV, pruned {pruned})",
        "old_hv": old_hv_eff,
        "new_hv": new_hv_eff,
        "pruned": pruned,
        "state": new_state,
    }


def load_pareto(folder: Path) -> dict[str, Any] | None:
    path = folder / _PARETO_FILE
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("frontier"), list):
            return data
    except (OSError, ValueError):
        pass
    return None


def save_pareto(folder: Path, state: dict[str, Any]) -> Path:
    state["updated_at"] = time.time()
    path = folder / _PARETO_FILE
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    return path


def format_values(values: dict[str, float], objectives: list[dict[str, str]]) -> str:
    return ", ".join(f"{o['name']}={values[o['name']]:g}" for o in objectives if o["name"] in values)
