"""Structured per-case telemetry (cases.jsonl), flaky quarantine, and complementary lane analysis."""
from __future__ import annotations

import json
import math
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

from hc import stats as hc_stats

_CASES_FILE = "cases.jsonl"


def parse_case_records(output_text: str, direction: str = "max") -> list[dict[str, Any]]:
    """Parse structured JSONL per-case rows (or key=value fallback) from check stdout."""
    records: list[dict[str, Any]] = []
    seen_json_ids: set[str] = set()
    for raw in (output_text or "").splitlines():
        line = raw.strip()
        if not (line.startswith("{") and line.endswith("}")):
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        cid = None
        for key in ("case_id", "case", "id"):
            if obj.get(key) is not None:
                cid = obj.get(key)
                break
        if cid is None:
            continue
        case_id = str(cid).strip()
        if not case_id:
            continue
        raw_score = obj.get("score")
        raw_passed = obj.get("passed")
        if isinstance(raw_passed, bool):
            passed = raw_passed
        elif not isinstance(raw_score, bool) and isinstance(raw_score, (int, float)) and math.isfinite(float(raw_score)):
            passed = (float(raw_score) <= 0) if direction == "min" else (float(raw_score) > 0)
        else:
            passed = False
        if not isinstance(raw_score, bool) and isinstance(raw_score, (int, float)) and math.isfinite(float(raw_score)):
            score = float(raw_score)
        else:
            score = 1.0 if passed else 0.0
        raw_lat = obj.get("latency_ms")
        latency_ms = (
            float(raw_lat)
            if not isinstance(raw_lat, bool) and isinstance(raw_lat, (int, float)) and math.isfinite(float(raw_lat))
            else None
        )
        raw_err = obj.get("error_class")
        error_class = str(raw_err).strip() if raw_err is not None and str(raw_err).strip() else None
        raw_slice = obj.get("slice") or obj.get("category") or obj.get("tag") or obj.get("domain")
        slice_val = str(raw_slice).strip() if raw_slice is not None and str(raw_slice).strip() else None
        raw_stage = obj.get("stage") or obj.get("failure_stage")
        stage_val = str(raw_stage).strip() if raw_stage is not None and str(raw_stage).strip() else None
        raw_cost = obj.get("cost_usd")
        cost_usd = (
            float(raw_cost)
            if not isinstance(raw_cost, bool) and isinstance(raw_cost, (int, float)) and math.isfinite(float(raw_cost))
            else None
        )
        seen_json_ids.add(case_id)
        rec_out: dict[str, Any] = {
            "case_id": case_id,
            "passed": passed,
            "score": score,
            "latency_ms": latency_ms,
            "error_class": error_class,
        }
        if slice_val is not None:
            rec_out["slice"] = slice_val
        if stage_val is not None:
            rec_out["stage"] = stage_val
        if cost_usd is not None:
            rec_out["cost_usd"] = cost_usd
        records.append(rec_out)

    if not records:
        kv = hc_stats.parse_case_scores(output_text or "")
        for case_id, val in kv.items():
            records.append({
                "case_id": case_id,
                "passed": (val <= 0) if direction == "min" else (val > 0),
                "score": float(val),
                "latency_ms": None,
                "error_class": None,
            })
    return records


def record_run_outputs(
    target_dir: Path,
    run_outputs: list[str],
    *,
    step: int,
    commit: str | None = None,
    lane: str | None = None,
    direction: str = "max",
) -> int:
    """Append structured per-case rows from each check attempt into target_dir/cases.jsonl."""
    if not run_outputs:
        return 0
    rows_to_write: list[str] = []
    now = time.time()
    for run_idx, text in enumerate(run_outputs):
        parsed = parse_case_records(text, direction=direction)
        for rec in parsed:
            row = {
                "step": int(step),
                "run": int(run_idx),
                "commit": commit,
                "lane": lane,
                "case_id": rec["case_id"],
                "passed": bool(rec["passed"]),
                "score": float(rec["score"]),
                "latency_ms": rec["latency_ms"],
                "error_class": rec["error_class"],
                "ts": now,
            }
            if rec.get("slice") is not None:
                row["slice"] = rec["slice"]
            if rec.get("stage") is not None:
                row["stage"] = rec["stage"]
            if rec.get("cost_usd") is not None:
                row["cost_usd"] = rec["cost_usd"]
            rows_to_write.append(json.dumps(row))
    if not rows_to_write:
        return 0
    target_dir.mkdir(parents=True, exist_ok=True)
    cases_path = target_dir / _CASES_FILE
    with cases_path.open("a", encoding="utf-8") as handle:
        handle.write("\n".join(rows_to_write) + "\n")
    return len(rows_to_write)


def load_case_rows(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    out: list[dict[str, Any]] = []
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict) and obj.get("case_id"):
                out.append(obj)
        except ValueError:
            continue
    return out


def _lane_pass_map(lane_dir: Path) -> dict[str, bool]:
    """Return latest per-case pass status for a race lane."""
    rows = load_case_rows(lane_dir / _CASES_FILE)
    if rows:
        result: dict[str, bool] = {}
        for r in rows:
            result[str(r["case_id"])] = bool(r.get("passed"))
        return result
    last_txt = lane_dir / "last.txt"
    if last_txt.is_file():
        recs = parse_case_records(last_txt.read_text(encoding="utf-8", errors="replace"))
        return {r["case_id"]: bool(r["passed"]) for r in recs}
    return {}


def analyze_telemetry(folder: Path) -> dict[str, Any]:
    """Summarize cases.jsonl: flaky quarantine, failure clusters, and complementary race lanes."""
    rows = load_case_rows(folder / _CASES_FILE)
    by_step_case: dict[tuple[int, str], list[dict[str, Any]]] = defaultdict(list)
    all_case_ids: set[str] = set()
    latest_step = -1
    for r in rows:
        step = int(r.get("step", 0))
        cid = str(r["case_id"])
        all_case_ids.add(cid)
        if step > latest_step:
            latest_step = step
        by_step_case[(step, cid)].append(r)

    # Flaky quarantine: any case whose pass/fail or numeric score fluctuates across repeat runs of the same step.
    flaky_set: set[str] = set()
    for (_step, cid), group in by_step_case.items():
        if len(group) < 2:
            continue
        passed_vals = {bool(g.get("passed")) for g in group}
        scores = [float(g.get("score", 0.0)) for g in group]
        if len(passed_vals) > 1 or (max(scores) - min(scores) > 1e-9):
            flaky_set.add(cid)

    # Failure clusters reflect active failures on the latest step (do not resurrect already-fixed clusters).
    cluster_cases: dict[str, set[str]] = defaultdict(set)
    cluster_counts: dict[str, int] = defaultdict(int)
    latest_rows = [r for r in rows if int(r.get("step", 0)) == latest_step] if latest_step >= 0 else []
    for r in latest_rows:
        err = r.get("error_class")
        passed = bool(r.get("passed"))
        if not passed or err:
            label = str(err) if err else "failed"
            cluster_cases[label].add(str(r["case_id"]))
            cluster_counts[label] += 1

    failure_clusters = [
        {"error_class": k, "count": cluster_counts[k], "cases": sorted(cluster_cases[k])}
        for k in sorted(cluster_counts, key=lambda key: (-cluster_counts[key], key))
    ]

    # Complementary lane detection across checked race lanes.
    complementary_lanes: list[dict[str, Any]] = []
    lanes_dir = folder / "lanes"
    if lanes_dir.is_dir():
        lane_maps: list[tuple[str, dict[str, bool]]] = []
        for child in sorted(lanes_dir.iterdir()):
            if child.is_dir() and not child.name.startswith("_"):
                lmap = _lane_pass_map(child)
                if lmap:
                    lane_maps.append((child.name, lmap))
        for i in range(len(lane_maps)):
            name_a, map_a = lane_maps[i]
            for j in range(i + 1, len(lane_maps)):
                name_b, map_b = lane_maps[j]
                keys = sorted(set(map_a.keys()) | set(map_b.keys()))
                only_a = [k for k in keys if map_a.get(k, False) and not map_b.get(k, False)]
                only_b = [k for k in keys if map_b.get(k, False) and not map_a.get(k, False)]
                both = [k for k in keys if map_a.get(k, False) and map_b.get(k, False)]
                if only_a and only_b:
                    complementary_lanes.append({
                        "lanes": [name_a, name_b],
                        "only_a": only_a,
                        "only_b": only_b,
                        "combined_fixed": len(only_a) + len(only_b) + len(both),
                    })

    return {
        "total_records": len(rows),
        "total_cases": len(all_case_ids),
        "latest_step": latest_step if latest_step >= 0 else None,
        "flaky_cases": sorted(flaky_set),
        "failure_clusters": failure_clusters,
        "complementary_lanes": complementary_lanes,
    }
