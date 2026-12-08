"""Deterministic <1.2KB Tactical Compass: fuses state, failures, slices, stage bottlenecks, cache stats, and next action into 1 call."""
from __future__ import annotations

import json
import shlex
from pathlib import Path
from typing import Any

from hc import generalize as hc_gen
from hc import pareto as hc_pareto
from hc import telemetry as hc_tel
from hc import turbo as hc_turbo


def build_compass(
    folder: Path,
    card: dict[str, Any],
    log_rows: list[dict[str, Any]],
    *,
    bar_reached: bool = False,
    kept_since_holdout: int = 0,
    holdout_checkpoint_due: bool = False,
    stall: bool = False,
    thrash_msg: str | None = None,
    overfit_warning: str | None = None,
    low_transfer_warning: str | None = None,
    plateau_warning: str | None = None,
    gap_warning: str | None = None,
    holdout_target_met: bool | None = None,
    transfer_ratio: float | None = None,
) -> dict[str, Any]:
    """Compute one compact, high-signal tactical brief for both agents and humans."""
    name = str(card.get("name") or folder.name)
    direction = str(card.get("direction") or "max")
    best_obj = card.get("best") or {}
    best_score = best_obj.get("score")
    baseline = card.get("baseline")
    target = card.get("target")
    holdout_target = card.get("holdout_target")
    has_holdout = bool(card.get("holdout"))
    select_on = str(card.get("select_on") or "dev")

    steps = [r for r in log_rows if r.get("kind") == "step"]
    holdouts = [r for r in log_rows if r.get("kind") == "holdout" and isinstance(r.get("score"), (int, float))]
    latest_ho = float(holdouts[-1]["score"]) if holdouts else None
    kept_n = sum(1 for r in steps if r.get("result") == "kept")
    undone_recent = [
        str(r.get("idea") or "").strip()
        for r in reversed(steps[-12:])
        if r.get("result") != "kept" and str(r.get("idea") or "").strip()
    ][:5]

    tel = hc_tel.analyze_telemetry(folder)
    slices = hc_gen.compute_slice_report(folder)
    cache_stats = hc_turbo.EvalCache(folder, enabled=False).stats()
    pstate = hc_pareto.load_pareto(folder) if card.get("objectives") else None

    # Active race lanes
    lanes_dir = folder / "lanes"
    winning_lanes: list[str] = []
    if lanes_dir.is_dir():
        for child in sorted(lanes_dir.iterdir()):
            meta_p = child / "lane.json"
            if child.is_dir() and not child.name.startswith("_") and meta_p.is_file():
                try:
                    m = json.loads(meta_p.read_text(encoding="utf-8"))
                    if m.get("beats_best") and m.get("status") != "promoted":
                        winning_lanes.append(child.name)
                except (OSError, ValueError):
                    pass

    climb_cmd = "python3 .hill-climb/engine/climb.py"
    action = "fix_failures"
    phase = "climbing"
    headline = ""
    next_command = f'{climb_cmd} try "<focused hypothesis>" --name {shlex.quote(name)}'

    if bar_reached and (not has_holdout or kept_since_holdout == 0):
        phase = "ready-to-ship"
        action = "audit_and_ship"
        headline = f"Bar reached ({best_score} vs {target}). Run strict audit and sign PR attestation before merging."
        next_command = f"{climb_cmd} audit {shlex.quote(name)} --strict && {climb_cmd} attest {shlex.quote(name)}"
    elif overfit_warning or low_transfer_warning or plateau_warning or gap_warning:
        phase = "overfitting"
        action = "ablate_bloat"
        headline = overfit_warning or low_transfer_warning or plateau_warning or gap_warning or "Generalization warning active."
        next_command = f"{climb_cmd} ablate {shlex.quote(name)} --json"
    elif winning_lanes:
        if tel.get("complementary_lanes"):
            pair = tel["complementary_lanes"][0]["lanes"]
            phase = "ready-to-graft"
            action = "graft_complementary"
            headline = f"Complementary race lanes ({pair[0]} + {pair[1]}) fix disjoint cases. Graft them before promoting."
            next_command = f"{climb_cmd} race graft {shlex.quote(pair[0])} {shlex.quote(pair[1])} --name {shlex.quote(name)} --json"
        else:
            phase = "ready-to-promote"
            action = "promote_lane"
            headline = f"Winning race lane '{winning_lanes[0]}' ready to promote."
            next_command = f"{climb_cmd} race promote {shlex.quote(winning_lanes[0])} --name {shlex.quote(name)}"
    elif has_holdout and (holdout_checkpoint_due or (bar_reached and kept_since_holdout > 0)):
        phase = "holdout-due"
        action = "run_holdout"
        headline = f"{kept_since_holdout} kept step(s) since last blind holdout check. Verify generalization before continuing."
        next_command = f'{climb_cmd} holdout {shlex.quote(name)} --why "checkpoint"'
    elif thrash_msg or stall:
        phase = "thrashing" if thrash_msg else "stalled"
        action = "fan_out_race"
        headline = thrash_msg or "3+ undone steps. Stop tweaking the same idea; fan out 2-3 orthogonal race lanes."
        next_command = f"{climb_cmd} race start lane-a lane-b --name {shlex.quote(name)}"
    else:
        top_cluster = tel["failure_clusters"][0] if tel.get("failure_clusters") else None
        top_stage = slices["stage_bottlenecks"][0] if slices.get("stage_bottlenecks") else None
        worst = slices.get("worst_slice")
        if top_stage and top_stage.get("share", 0) >= 0.45 and top_stage["stage"] != "unknown":
            headline = (
                f"Climbing ({best_score} vs {target}). Biggest bottleneck: stage '{top_stage['stage']}' "
                f"({int(round(top_stage['share'] * 100))}% of failures, {top_stage['failed_cases']} cases)."
            )
        elif worst and worst.get("pass_rate", 1.0) < 0.99 and len(slices.get("slices", [])) >= 2:
            headline = (
                f"Climbing ({best_score} vs {target}). Worst slice: '{worst['slice']}' "
                f"at {int(round(worst['pass_rate'] * 100))}% ({len(worst['failed_cases'])} failing)."
            )
        elif top_cluster:
            headline = (
                f"Climbing ({best_score} vs {target}). Top failure cluster: '{top_cluster['error_class']}' "
                f"({top_cluster['count']} hit(s): {', '.join(top_cluster['cases'][:4])})."
            )
        else:
            headline = f"Climbing cleanly ({best_score} vs {target}, {kept_n}/{len(steps)} kept)."

    return {
        "name": name,
        "phase": phase,
        "action": action,
        "headline": headline,
        "next_command": next_command,
        "direction": direction,
        "select_on": select_on,
        "scores": {
            "baseline": baseline,
            "best": best_score,
            "dev_best": best_obj.get("dev_score", best_score),
            "val_best": best_obj.get("val_score"),
            "target": target,
            "holdout_latest": latest_ho,
            "holdout_target": holdout_target,
            "holdout_target_met": holdout_target_met,
            "transfer_ratio": transfer_ratio,
        },
        "steps": {"total": len(steps), "kept": kept_n, "kept_since_holdout": kept_since_holdout},
        "top_failure_clusters": (tel.get("failure_clusters") or [])[:3],
        "flaky_cases": (tel.get("flaky_cases") or [])[:8],
        "worst_slice": slices.get("worst_slice"),
        "slice_gap": slices.get("slice_gap", 0.0),
        "forgetting_slices": (slices.get("forgetting_slices") or [])[:3],
        "stage_bottlenecks": (slices.get("stage_bottlenecks") or [])[:3],
        "dead_ends": undone_recent,
        "winning_lanes": winning_lanes,
        "complementary_lanes": (tel.get("complementary_lanes") or [])[:2],
        "pareto_points": len(pstate.get("frontier") or []) if pstate else 0,
        "cache": cache_stats,
        "locked": card.get("lock") or [],
    }


def format_compass_text(compass: dict[str, Any]) -> str:
    sc = compass["scores"]
    lines = [
        f"Compass [{compass['name']}] · {compass['phase'].upper()} -> {compass['action']}",
        f"Headline   {compass['headline']}",
        f"Scores     best={sc['best']} (target={sc['target']}) | dev={sc['dev_best']} | val={sc['val_best']} | holdout={sc['holdout_latest']} (target={sc['holdout_target']})",
    ]
    if sc.get("transfer_ratio") is not None:
        lines.append(f"Transfer   {round(float(sc['transfer_ratio']) * 100)}%")
    if compass.get("top_failure_clusters"):
        fc = ", ".join(f"{c['error_class']}({c['count']})" for c in compass["top_failure_clusters"])
        lines.append(f"Failures   {fc}")
    if compass.get("worst_slice"):
        ws = compass["worst_slice"]
        lines.append(f"WorstSlice {ws['slice']} ({round(ws['pass_rate'] * 100)}%, {ws['cases']} cases, gap={round(compass.get('slice_gap', 0.0) * 100)}%)")
    if compass.get("stage_bottlenecks"):
        sb = compass["stage_bottlenecks"][0]
        lines.append(f"Bottleneck stage '{sb['stage']}' ({round(sb['share'] * 100)}% of failures)")
    if compass.get("dead_ends"):
        lines.append(f"DeadEnds   {' | '.join(compass['dead_ends'][:3])}")
    c = compass.get("cache") or {}
    if c.get("hits", 0) > 0:
        lines.append(f"EvalCache  {c['hits']} hit(s), {c['seconds_saved']}s saved ({round(c['hit_rate'] * 100)}% hit rate)")
    lines.append(f"NextCmd    {compass['next_command']}")
    return "\n".join(lines)
