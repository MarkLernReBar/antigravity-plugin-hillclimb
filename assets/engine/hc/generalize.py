"""Active Generalization Engine: Group-DRO worst-slice analysis, stage bottlenecks, counterfactual ablation, and zero-holdout stress tests."""
from __future__ import annotations

import json
import math
import subprocess
import tempfile
import uuid
from collections import defaultdict
from pathlib import Path
from typing import Any, Callable

from hc import adversarial as hc_adv
from hc import telemetry as hc_tel


def compute_slice_report(
    folder: Path,
    *,
    rows: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Compute per-slice accuracy/score, worst-slice DRO floor, forgetting regressions, and stage bottleneck attribution."""
    all_rows = rows if rows is not None else hc_tel.load_case_rows(folder / "cases.jsonl")
    if not all_rows:
        return {
            "latest_step": None,
            "slices": [],
            "worst_slice": None,
            "slice_gap": 0.0,
            "forgetting_slices": [],
            "stage_bottlenecks": [],
            "total_cost_usd": 0.0,
        }

    by_step: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for r in all_rows:
        by_step[int(r.get("step", 0))].append(r)
    steps = sorted(by_step.keys())
    latest_step = steps[-1]
    latest_rows = by_step[latest_step]

    def _agg_slices(step_rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
        grp: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in step_rows:
            sl = str(r.get("slice") or r.get("category") or r.get("tag") or "default").strip() or "default"
            grp[sl].append(r)
        out: dict[str, dict[str, Any]] = {}
        for sl, items in grp.items():
            # Deduplicate repeat runs by taking mean per case_id
            per_case: dict[str, list[dict[str, Any]]] = defaultdict(list)
            for it in items:
                per_case[str(it["case_id"])].append(it)
            pass_vals = [1.0 if all(bool(x.get("passed")) for x in g) else 0.0 for g in per_case.values()]
            scores = [sum(float(x.get("score", 0.0)) for x in g) / len(g) for g in per_case.values()]
            out[sl] = {
                "slice": sl,
                "cases": len(per_case),
                "pass_rate": round(sum(pass_vals) / len(pass_vals), 4),
                "mean_score": round(sum(scores) / len(scores), 4),
                "failed_cases": sorted(cid for cid, g in per_case.items() if not all(bool(x.get("passed")) for x in g)),
            }
        return out

    latest_agg = _agg_slices(latest_rows)
    slices_sorted = sorted(latest_agg.values(), key=lambda x: (x["pass_rate"], x["mean_score"], x["slice"]))
    worst_slice = slices_sorted[0] if slices_sorted else None
    best_rate = max((s["pass_rate"] for s in slices_sorted), default=0.0)
    worst_rate = worst_slice["pass_rate"] if worst_slice else 0.0
    slice_gap = round(best_rate - worst_rate, 4)

    # Catastrophic forgetting: slices whose best historical pass_rate exceeds latest pass_rate by > 0.05
    peak_by_slice: dict[str, float] = {}
    for st in steps[:-1]:
        for sl, info in _agg_slices(by_step[st]).items():
            peak_by_slice[sl] = max(peak_by_slice.get(sl, 0.0), info["pass_rate"])
    forgetting: list[dict[str, Any]] = []
    for sl, info in latest_agg.items():
        peak = peak_by_slice.get(sl, 0.0)
        if peak - info["pass_rate"] > 0.05 + 1e-9:
            forgetting.append({
                "slice": sl,
                "peak_pass_rate": peak,
                "current_pass_rate": info["pass_rate"],
                "drop": round(peak - info["pass_rate"], 4),
            })
    forgetting.sort(key=lambda x: (-x["drop"], x["slice"]))

    # Stage bottleneck attribution (for agent pipelines / multi-stage systems)
    stage_fails: dict[str, set[str]] = defaultdict(set)
    total_failed_cases: set[str] = set()
    total_cost = 0.0
    for r in latest_rows:
        c = r.get("cost_usd")
        if isinstance(c, (int, float)) and not isinstance(c, bool) and math.isfinite(float(c)):
            total_cost += float(c)
        if not bool(r.get("passed")):
            cid = str(r["case_id"])
            total_failed_cases.add(cid)
            st_name = str(r.get("stage") or r.get("error_class") or "unknown").strip() or "unknown"
            stage_fails[st_name].add(cid)
    denom = max(1, len(total_failed_cases))
    stage_bottlenecks = [
        {
            "stage": st,
            "failed_cases": len(cids),
            "share": round(len(cids) / denom, 4),
            "cases": sorted(cids)[:12],
        }
        for st, cids in sorted(stage_fails.items(), key=lambda kv: (-len(kv[1]), kv[0]))
    ]

    return {
        "latest_step": latest_step,
        "slices": slices_sorted,
        "worst_slice": worst_slice,
        "slice_gap": slice_gap,
        "forgetting_slices": forgetting,
        "stage_bottlenecks": stage_bottlenecks,
        "total_cost_usd": round(total_cost, 6),
    }


def ablate_diff_files(
    *,
    repo_root: Path,
    base_ref: str,
    locked_paths: list[str],
    eval_fn: Callable[[Path], tuple[float, float | None, bool]],
    direction: str = "max",
    select_on: str = "dev",
    baseline_dev: float,
    baseline_val: float | None,
    tolerance: float = 1e-6,
) -> dict[str, Any]:
    """Counterfactually revert each changed non-locked file in an isolated worktree to detect zero-gain / Dev-only bloat."""
    root = Path(repo_root).resolve()
    diff_out = subprocess.run(
        ["git", "diff", "--name-only", f"{base_ref}..HEAD"],
        cwd=str(root), capture_output=True, text=True, check=True,
    ).stdout
    locked_norm = {p.replace("\\", "/").lstrip("./").rstrip("/") for p in (locked_paths or [])}

    def _is_locked(rel: str) -> bool:
        n = rel.replace("\\", "/").lstrip("./")
        return any(n == lp or n.startswith(lp + "/") for lp in locked_norm if lp)

    candidates = [
        ln.strip() for ln in diff_out.splitlines()
        if ln.strip() and not ln.strip().startswith(".hill-climb/") and not _is_locked(ln.strip())
    ]
    if not candidates:
        return {"base": base_ref, "files_tested": 0, "prunable_files": [], "results": []}

    results: list[dict[str, Any]] = []
    prunable: list[str] = []

    with tempfile.TemporaryDirectory(prefix="hc-ablate-") as tmp_str:
        wt = Path(tmp_str) / f"wt-{uuid.uuid4().hex[:8]}"
        subprocess.run(["git", "worktree", "add", "--detach", str(wt), "HEAD"], cwd=str(root), capture_output=True, check=True)
        try:
            for rel in candidates:
                # Count diff lines for this file
                ns = subprocess.run(
                    ["git", "diff", "--numstat", f"{base_ref}..HEAD", "--", rel],
                    cwd=str(root), capture_output=True, text=True,
                ).stdout.strip().splitlines()
                diff_lines = 0
                if ns:
                    parts = ns[0].split("\t")
                    if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
                        diff_lines = int(parts[0]) + int(parts[1])

                # Restore this single file to base_ref (or delete if added after base_ref)
                in_base = subprocess.run(
                    ["git", "cat-file", "-e", f"{base_ref}:{rel}"],
                    cwd=str(wt), capture_output=True,
                ).returncode == 0
                if in_base:
                    subprocess.run(["git", "checkout", base_ref, "--", rel], cwd=str(wt), capture_output=True, check=True)
                else:
                    target = wt / rel
                    if target.exists():
                        target.unlink()

                try:
                    dev_s, val_s, guards_ok = eval_fn(wt)
                    if direction == "min":
                        dev_preserved = dev_s <= baseline_dev + tolerance
                        val_preserved = (val_s <= baseline_val + tolerance) if (val_s is not None and baseline_val is not None) else dev_preserved
                    else:
                        dev_preserved = dev_s >= baseline_dev - tolerance
                        val_preserved = (val_s >= baseline_val - tolerance) if (val_s is not None and baseline_val is not None) else dev_preserved

                    # A file is prunable bloat if removing it keeps guards green AND preserves val (or dev when no val)
                    is_prunable = bool(guards_ok and (val_preserved if (baseline_val is not None and select_on in ("val", "min")) else (dev_preserved and val_preserved)))
                    dev_only_overfit = bool(guards_ok and baseline_val is not None and val_preserved and not dev_preserved)
                    if is_prunable:
                        prunable.append(rel)
                    results.append({
                        "file": rel,
                        "diff_lines": diff_lines,
                        "dev_without": dev_s,
                        "val_without": val_s,
                        "guards_ok": guards_ok,
                        "prunable": is_prunable,
                        "dev_only_overfit": dev_only_overfit,
                    })
                except Exception as exc:
                    results.append({
                        "file": rel,
                        "diff_lines": diff_lines,
                        "error": str(exc)[:180],
                        "prunable": False,
                        "dev_only_overfit": False,
                    })
                finally:
                    # Reset worktree back to HEAD for the next single-file ablation
                    subprocess.run(["git", "checkout", "--force", "HEAD"], cwd=str(wt), capture_output=True)
                    subprocess.run(["git", "clean", "-fdq"], cwd=str(wt), capture_output=True)
        finally:
            subprocess.run(["git", "worktree", "remove", "--force", str(wt)], cwd=str(root), capture_output=True)

    return {
        "base": base_ref,
        "files_tested": len(candidates),
        "prunable_files": prunable,
        "total_prunable_lines": sum(int(r.get("diff_lines", 0)) for r in results if r.get("prunable")),
        "results": results,
    }


def run_zero_holdout_stress_test(
    cases_path: Path,
    candidate_cmd: str,
    *,
    max_drop: float = 0.10,
    timeout: int = 30,
    cwd: Path | str | None = None,
) -> dict[str, Any]:
    """Run domain-agnostic metamorphic + boundary stress checks without consuming any blind holdout query."""
    inv = hc_adv.run_metamorphic_invariance(
        cases_path, candidate_cmd, max_drop=max_drop, timeout=timeout, cwd=cwd,
    )
    # Extra boundary resilience checks (empty input, huge repeated input, unicode + control chars)
    boundary_cases = [
        {"id": "stress_empty", "input": "", "text": ""},
        {"id": "stress_unicode", "input": "Héllo 🚀 — naïve café 日本語", "text": "Héllo 🚀 — naïve café 日本語"},
        {"id": "stress_long", "input": ("boundary stress test " * 250).strip(), "text": ("boundary stress test " * 250).strip()},
    ]
    crashes: list[dict[str, Any]] = []
    for bc in boundary_cases:
        try:
            proc = subprocess.run(
                candidate_cmd, shell=True, input=json.dumps(bc),
                text=True, capture_output=True, timeout=timeout, cwd=str(cwd) if cwd else None,
            )
            if proc.returncode != 0:
                crashes.append({"case": bc["id"], "returncode": proc.returncode, "stderr": (proc.stderr or "").strip()[:160]})
        except subprocess.TimeoutExpired:
            crashes.append({"case": bc["id"], "returncode": -1, "stderr": f"timed out after {timeout}s"})

    boundary_rate = round((len(boundary_cases) - len(crashes)) / len(boundary_cases), 4)
    stability = round(0.75 * max(0.0, 1.0 - float(inv.get("drop", 1.0))) + 0.25 * boundary_rate, 4)
    return {
        "stable": bool(inv.get("invariant")) and len(crashes) == 0,
        "stability_score": stability,
        "invariance": inv,
        "boundary_pass_rate": boundary_rate,
        "boundary_crashes": crashes,
    }
