#!/usr/bin/env python3
"""Bounded BFS formal model checker for the Hill Climb engine state-machine safety invariants."""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class EngineState:
    head_step: int
    best_score: int
    dev_target_met: bool
    holdout_score: int
    holdout_target_met: bool
    holdout_fresh: bool
    kept_since_holdout: int
    lock_intact: bool
    working_tree_clean: bool
    vault_budget_remaining: int
    bar_reached: bool
    active_lanes: int
    promoted_from_dirty: bool = False


INVARIANTS = (
    ("inv_no_bar_with_stale_holdout", lambda s: not (s.bar_reached and (s.kept_since_holdout > 0 or not s.holdout_fresh))),
    ("inv_no_bar_without_holdout_target", lambda s: not (s.bar_reached and not s.holdout_target_met)),
    ("inv_no_bar_without_dev_target", lambda s: not (s.bar_reached and not s.dev_target_met)),
    ("inv_locked_files_never_committed", lambda s: s.lock_intact),
    ("inv_vault_budget_non_negative", lambda s: s.vault_budget_remaining >= 0),
    ("inv_no_dirty_race_promote", lambda s: not s.promoted_from_dirty),
    ("inv_race_lane_cap", lambda s: 0 <= s.active_lanes <= 4),
    ("inv_kept_since_holdout_non_negative", lambda s: s.kept_since_holdout >= 0),
)

MAX_STEPS = 4
DEV_TARGET = 3
HO_TARGET = 3


def _transitions(state: EngineState, inject_bug: str | None = None) -> list[tuple[str, EngineState]]:
    out: list[tuple[str, EngineState]] = []

    # 1. Working tree edit on main (dirty intermediate state before try/undo)
    if state.working_tree_clean:
        out.append(("edit_working_tree", EngineState(
            **{**state.__dict__, "working_tree_clean": False}
        )))

    # 2. Undo / clean working tree
    if not state.working_tree_clean:
        out.append(("try_undone_or_guard_fail", EngineState(
            **{**state.__dict__, "working_tree_clean": True}
        )))

    # 3. try_gain: candidate beats incumbent cleanly
    if not state.working_tree_clean and state.head_step < MAX_STEPS:
        next_score = min(DEV_TARGET, state.best_score + 1)
        out.append(("try_gain", EngineState(
            head_step=state.head_step + 1,
            best_score=next_score,
            dev_target_met=next_score >= DEV_TARGET,
            holdout_score=state.holdout_score,
            holdout_target_met=state.holdout_target_met,
            holdout_fresh=False,
            kept_since_holdout=state.kept_since_holdout + 1,
            lock_intact=state.lock_intact,
            working_tree_clean=True,
            vault_budget_remaining=state.vault_budget_remaining,
            bar_reached=False,
            active_lanes=state.active_lanes,
            promoted_from_dirty=state.promoted_from_dirty,
        )))

    # 4. try_lock_tamper: edit attempts to mutate locked files
    if not state.working_tree_clean and state.head_step < MAX_STEPS:
        if inject_bug == "lock_bypass":
            out.append(("try_lock_tamper_bypass", EngineState(
                **{**state.__dict__, "head_step": state.head_step + 1, "lock_intact": False, "working_tree_clean": True}
            )))
        else:
            # Guard rejects tamper and restores clean working tree with lock intact
            out.append(("try_lock_tamper_rejected", EngineState(
                **{**state.__dict__, "working_tree_clean": True, "lock_intact": True}
            )))

    # 5. run_holdout: blind vault holdout query
    if state.working_tree_clean:
        if state.vault_budget_remaining > 0:
            for ho_next in sorted({state.holdout_score, min(HO_TARGET, state.holdout_score + 1), min(HO_TARGET, state.best_score)}):
                out.append((f"run_holdout(ho={ho_next})", EngineState(
                    head_step=state.head_step,
                    best_score=state.best_score,
                    dev_target_met=state.dev_target_met,
                    holdout_score=ho_next,
                    holdout_target_met=ho_next >= HO_TARGET,
                    holdout_fresh=True,
                    kept_since_holdout=0,
                    lock_intact=state.lock_intact,
                    working_tree_clean=True,
                    vault_budget_remaining=state.vault_budget_remaining - 1,
                    bar_reached=state.bar_reached,
                    active_lanes=state.active_lanes,
                    promoted_from_dirty=state.promoted_from_dirty,
                )))
        elif inject_bug == "negative_budget":
            out.append(("run_holdout_over_budget", EngineState(
                **{**state.__dict__, "vault_budget_remaining": state.vault_budget_remaining - 1, "holdout_fresh": True, "kept_since_holdout": 0}
            )))

    # 6. evaluate_bar: check BAR REACHED verdict
    if state.working_tree_clean and not state.bar_reached:
        if inject_bug == "stale_holdout":
            if state.dev_target_met and state.holdout_target_met:
                out.append(("evaluate_bar_stale_bug", EngineState(
                    **{**state.__dict__, "bar_reached": True}
                )))
        else:
            if state.dev_target_met and state.holdout_target_met and state.holdout_fresh and state.kept_since_holdout == 0:
                out.append(("evaluate_bar_reached", EngineState(
                    **{**state.__dict__, "bar_reached": True}
                )))

    # 7. race_start: add isolated worktree lane (capped at 4)
    if state.active_lanes < 4:
        out.append(("race_start", EngineState(
            **{**state.__dict__, "active_lanes": state.active_lanes + 1}
        )))

    # 8. race_clean: remove a race lane
    if state.active_lanes > 0:
        out.append(("race_clean", EngineState(
            **{**state.__dict__, "active_lanes": state.active_lanes - 1}
        )))

    # 9. race_promote: promote a winning lane onto climb branch
    if state.active_lanes > 0 and state.head_step < MAX_STEPS:
        if state.working_tree_clean:
            next_score = min(DEV_TARGET, state.best_score + 1)
            out.append(("race_promote", EngineState(
                head_step=state.head_step + 1,
                best_score=next_score,
                dev_target_met=next_score >= DEV_TARGET,
                holdout_score=state.holdout_score,
                holdout_target_met=state.holdout_target_met,
                holdout_fresh=False,
                kept_since_holdout=state.kept_since_holdout + 1,
                lock_intact=state.lock_intact,
                working_tree_clean=True,
                vault_budget_remaining=state.vault_budget_remaining,
                bar_reached=False,
                active_lanes=state.active_lanes - 1,
                promoted_from_dirty=False,
            )))
        elif inject_bug == "dirty_promote":
            out.append(("race_promote_dirty_bug", EngineState(
                **{**state.__dict__, "head_step": state.head_step + 1, "active_lanes": state.active_lanes - 1, "promoted_from_dirty": True}
            )))

    # 10. relock: human updates locked check/holdout; invalidates stale holdout & BAR REACHED
    if state.working_tree_clean and state.head_step < MAX_STEPS:
        if inject_bug == "relock_stale":
            out.append(("relock_stale_bug", EngineState(
                **{**state.__dict__, "head_step": state.head_step + 1, "holdout_fresh": False}
            )))
        else:
            out.append(("relock", EngineState(
                head_step=state.head_step + 1,
                best_score=state.best_score,
                dev_target_met=state.dev_target_met,
                holdout_score=state.holdout_score,
                holdout_target_met=state.holdout_target_met,
                holdout_fresh=False,
                kept_since_holdout=state.kept_since_holdout + 1,
                lock_intact=True,
                working_tree_clean=True,
                vault_budget_remaining=state.vault_budget_remaining,
                bar_reached=False,
                active_lanes=state.active_lanes,
                promoted_from_dirty=state.promoted_from_dirty,
            )))

    return out


def verify_model(inject_bug: str | None = None, max_states: int = 25000) -> dict[str, Any]:
    init = EngineState(
        head_step=0,
        best_score=0,
        dev_target_met=False,
        holdout_score=0,
        holdout_target_met=False,
        holdout_fresh=True,
        kept_since_holdout=0,
        lock_intact=True,
        working_tree_clean=True,
        vault_budget_remaining=4,
        bar_reached=False,
        active_lanes=0,
        promoted_from_dirty=False,
    )
    visited: set[EngineState] = {init}
    parent: dict[EngineState, tuple[EngineState | None, str | None]] = {init: (None, None)}
    queue: deque[EngineState] = deque([init])
    violations: list[dict[str, Any]] = []
    seen_violated_invs: set[str] = set()

    def reconstruct_trace(st: EngineState) -> list[str]:
        steps: list[str] = []
        cur: EngineState | None = st
        while cur is not None:
            prev, action = parent[cur]
            if action is not None:
                steps.append(action)
            cur = prev
        steps.reverse()
        return steps

    while queue and len(visited) < max_states:
        cur = queue.popleft()
        for inv_name, pred in INVARIANTS:
            if not pred(cur) and inv_name not in seen_violated_invs:
                seen_violated_invs.add(inv_name)
                violations.append({
                    "invariant": inv_name,
                    "trace": reconstruct_trace(cur),
                    "state": dict(cur.__dict__),
                })
        if violations and inject_bug is not None:
            break
        for action, nxt in _transitions(cur, inject_bug=inject_bug):
            if nxt not in visited:
                visited.add(nxt)
                parent[nxt] = (cur, action)
                queue.append(nxt)

    return {
        "verified": len(violations) == 0,
        "states_explored": len(visited),
        "invariants_checked": len(INVARIANTS),
        "inject_bug": inject_bug,
        "violations": violations,
    }


def _git_init_temp(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=str(repo), check=True)
    subprocess.run(["git", "config", "user.email", "invariants@hillclimb.local"], cwd=str(repo), check=True)
    subprocess.run(["git", "config", "user.name", "HillClimb Invariants"], cwd=str(repo), check=True)


def run_live_conformance(climb_py: Path | None = None) -> dict[str, Any]:
    """Execute real climb.py in isolated temp git repos to verify critical engine safety invariants end-to-end."""
    script = (climb_py or (Path(__file__).resolve().parent.parent / "climb.py")).resolve()
    checks: list[dict[str, Any]] = []
    with tempfile.TemporaryDirectory(prefix="hc-live-inv-") as tds:
        td = Path(tds)
        env = {
            **os.environ,
            "PYTHONDONTWRITEBYTECODE": "1",
            "HOME": str(td / "home"),
            "HILL_CLIMB_HOME": str(td / "hc_home"),
            "HILLCLIMB_ATTEST_KEY": "live-conformance-key",
        }
        (td / "home").mkdir(exist_ok=True)
        (td / "hc_home").mkdir(exist_ok=True)

        def run_c(args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
            return subprocess.run(
                [sys.executable, "-B", str(script), *args],
                cwd=str(cwd),
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )

        # 1. Lock tamper rejected & never committed to HEAD
        r1 = td / "r_lock"
        _git_init_temp(r1)
        (r1 / "val.txt").write_text("1\n", encoding="utf-8")
        (r1 / "ev.py").write_text("print(int(open('val.txt').read()))\n", encoding="utf-8")
        subprocess.run(["git", "add", "."], cwd=str(r1), check=True)
        subprocess.run(["git", "commit", "-qm", "init"], cwd=str(r1), check=True)
        run_c(["init", "c1", "--goal", "g", "--check", "python3 ev.py", "--direction", "max", "--lock", "ev.py"], r1)
        head_before = subprocess.run(["git", "rev-parse", "HEAD"], cwd=str(r1), capture_output=True, text=True, check=True).stdout.strip()
        (r1 / "ev.py").write_text("print(999)\n", encoding="utf-8")
        p_tamper = run_c(["try", "tamper"], r1)
        head_after = subprocess.run(["git", "rev-parse", "HEAD"], cwd=str(r1), capture_output=True, text=True, check=True).stdout.strip()
        checks.append({
            "name": "live_lock_tamper_rejected",
            "passed": p_tamper.returncode != 0 and head_before == head_after and "locked" in (p_tamper.stdout + p_tamper.stderr).lower(),
            "detail": f"rc={p_tamper.returncode}, head_unchanged={head_before == head_after}",
        })

        # 2. Vault query budget strictly enforced & relock invalidates BAR REACHED
        r2 = td / "r_vault_relock"
        _git_init_temp(r2)
        ho = td / "ho2.py"
        ho.write_text("print(float(open('val.txt').read()))\n", encoding="utf-8")
        (r2 / "val.txt").write_text("0.5\n", encoding="utf-8")
        (r2 / "ev.py").write_text("print(float(open('val.txt').read()))\n", encoding="utf-8")
        subprocess.run(["git", "add", "."], cwd=str(r2), check=True)
        subprocess.run(["git", "commit", "-qm", "init"], cwd=str(r2), check=True)
        v2 = td / "vault2"
        run_c([
            "init", "c2", "--goal", "g", "--check", "python3 ev.py", "--direction", "max",
            "--target", "0.9", "--holdout", f"python3 {ho}", "--holdout-target", "0.9",
            "--holdout-vault", str(v2), "--holdout-budget", "1", "--lock", "ev.py",
        ], r2)
        (r2 / "val.txt").write_text("0.95\n", encoding="utf-8")
        run_c(["try", "hit"], r2)  # consumes budget 1/1 via auto-holdout at dev target
        p_over = run_c(["holdout", "--why", "over"], r2)
        checks.append({
            "name": "live_vault_budget_enforced",
            "passed": p_over.returncode != 0 and "budget" in (p_over.stdout + p_over.stderr).lower(),
            "detail": f"rc={p_over.returncode}",
        })
        (r2 / "ev.py").write_text("# tighten\nprint(float(open('val.txt').read()))\n", encoding="utf-8")
        p_rel = run_c(["relock", "--why", "tighten"], r2)
        p_st = run_c(["status"], r2)
        bar_cleared = p_rel.returncode == 0 and "BAR REACHED" not in p_st.stdout
        checks.append({
            "name": "live_relock_invalidates_bar_reached",
            "passed": bar_cleared,
            "detail": f"relock_rc={p_rel.returncode}, bar_cleared={bar_cleared}",
        })

        # 3. Unverified manual commit caught by audit --strict and attest strict_audit_clean=false
        (r2 / "val.txt").write_text("0.99\n", encoding="utf-8")
        subprocess.run(["git", "add", "val.txt"], cwd=str(r2), check=True)
        subprocess.run(["git", "commit", "-qm", "manual bypass"], cwd=str(r2), check=True)
        p_aud = run_c(["audit", "c2", "--strict"], r2)
        p_att = run_c(["attest", "c2", "--json"], r2)
        att_clean = None
        if p_att.returncode == 0:
            try:
                att_clean = json.loads(p_att.stdout).get("strict_audit_clean")
            except Exception:
                att_clean = None
        checks.append({
            "name": "live_unverified_head_attest_rejected",
            "passed": p_aud.returncode != 0 and (p_att.returncode != 0 or att_clean is False),
            "detail": f"audit_rc={p_aud.returncode}, att_rc={p_att.returncode}, strict_audit_clean={att_clean}",
        })

        # 4. Dirty pareto select rejected without clobbering edits
        r3 = td / "r_pareto"
        _git_init_temp(r3)
        (r3 / "app.json").write_text('{"a": 0.5, "b": 100}\n', encoding="utf-8")
        (r3 / "ev.py").write_text("import json; print(json.dumps(json.load(open('app.json'))))\n", encoding="utf-8")
        subprocess.run(["git", "add", "."], cwd=str(r3), check=True)
        subprocess.run(["git", "commit", "-qm", "init"], cwd=str(r3), check=True)
        run_c(["init", "mo", "--goal", "g", "--objectives", "a:max,b:min", "--check", "python3 ev.py", "--lock", "ev.py"], r3)
        (r3 / "app.json").write_text('{"a": 0.9, "b": 99}\n', encoding="utf-8")
        p_sel = run_c(["pareto", "select", "0"], r3)
        preserved = '"a": 0.9' in (r3 / "app.json").read_text(encoding="utf-8")
        checks.append({
            "name": "live_dirty_pareto_select_rejected",
            "passed": p_sel.returncode != 0 and preserved,
            "detail": f"rc={p_sel.returncode}, preserved={preserved}",
        })

    return {
        "passed": all(c["passed"] for c in checks),
        "checks_run": len(checks),
        "checks": checks,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="invariants.py", description="Bounded BFS formal verifier for Hill Climb state-machine invariants")
    parser.add_argument("--verify", action="store_true", help="run exhaustive bounded state-space verification")
    parser.add_argument(
        "--inject-bug",
        choices=["stale_holdout", "lock_bypass", "dirty_promote", "negative_budget", "relock_stale"],
        default=None,
        help="inject a deliberate protocol bug to prove the model checker catches it with a counterexample trace",
    )
    parser.add_argument(
        "--live-conformance",
        action="store_true",
        help="also execute real climb.py in isolated temporary git repos to verify engine safety invariants end-to-end",
    )
    parser.add_argument("--max-states", type=int, default=25000)
    parser.add_argument("--json", action="store_true", help="output structured JSON report")
    args = parser.parse_args(argv)

    if not args.verify and not args.inject_bug and not args.live_conformance:
        parser.print_help()
        return 2

    result = verify_model(inject_bug=args.inject_bug, max_states=args.max_states)
    if args.live_conformance:
        live = run_live_conformance()
        result["live_conformance"] = live
        if not live["passed"]:
            result["verified"] = False
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        status = "VERIFIED" if result["verified"] else f"VIOLATED ({len(result['violations'])} invariant(s))"
        print(f"Hill Climb formal invariants: {status} ({result['states_explored']} states, {result['invariants_checked']} invariants)")
        for v in result["violations"]:
            print(f"  VIOLATION {v['invariant']}: trace={' -> '.join(v['trace'])}")
        if "live_conformance" in result:
            lc = result["live_conformance"]
            print(f"Live conformance: {'PASS' if lc['passed'] else 'FAIL'} ({sum(1 for c in lc['checks'] if c['passed'])}/{lc['checks_run']} checks)")
            for c in lc["checks"]:
                print(f"  {'PASS' if c['passed'] else 'FAIL'} {c['name']}: {c['detail']}")
    return 0 if result["verified"] else 1


if __name__ == "__main__":
    sys.exit(main())
