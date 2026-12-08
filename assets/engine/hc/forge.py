"""Zero-config repository auto-discovery & stratified leakage-free 3-split verifier forge."""
from __future__ import annotations

import csv
import hashlib
import json
import os
import shlex
import stat
from collections import defaultdict
from pathlib import Path
from typing import Any

_GROUP_KEY_CANDIDATES = (
    "domain", "category", "customer", "account", "company", "org",
    "slice", "tag", "repo", "project", "suite", "group",
)

_KIND_SPECS: dict[str, dict[str, Any]] = {
    "code": {
        "title": "Code Quality & Bug Fixing",
        "direction": "max",
        "metric": "passing tests / cases",
        "stat_test": "mcnemar",
        "prefer_simpler": True,
        "objectives": None,
    },
    "perf": {
        "title": "Latency, Throughput & Cost",
        "direction": "min",
        "metric": "p95 latency (ms)",
        "stat_test": "wilcoxon",
        "prefer_simpler": True,
        "objectives": None,
    },
    "agent": {
        "title": "AI Agent Quality, Cost & Speed",
        "direction": "max",
        "metric": "task completion & Pareto HV",
        "stat_test": None,
        "prefer_simpler": True,
        "objectives": "success_rate:max,latency_ms:min,cost_usd:min",
    },
    "prompt": {
        "title": "Prompt & Classification Accuracy",
        "direction": "max",
        "metric": "exact / rubric score",
        "stat_test": "bootstrap",
        "prefer_simpler": True,
        "objectives": None,
    },
    "rag": {
        "title": "Search & RAG Retrieval (MRR / NDCG)",
        "direction": "max",
        "metric": "mean reciprocal rank",
        "stat_test": "bootstrap",
        "prefer_simpler": False,
        "objectives": None,
    },
    "api": {
        "title": "API Reliability & Latency",
        "direction": "max",
        "metric": "contract pass rate & latency",
        "stat_test": None,
        "prefer_simpler": True,
        "objectives": "pass_rate:max,p95_ms:min",
    },
    "ui": {
        "title": "Interactive UX & User Flows",
        "direction": "max",
        "metric": "naive-user flow-ux score (0-10)",
        "stat_test": None,
        "prefer_simpler": False,
        "objectives": None,
    },
}


def discover_repo(repo_root: Path) -> dict[str, Any]:
    """Inspect any repository in <150ms and emit detected stack, guards, datasets, and ready-to-run climb blueprints."""
    root = Path(repo_root).resolve()
    languages: list[str] = []
    guards: list[str] = []
    test_commands: list[dict[str, str]] = []
    datasets: list[str] = []
    has_playwright = False
    has_agent_code = False

    pkg_path = root / "package.json"
    if pkg_path.is_file():
        languages.append("typescript/javascript")
        try:
            pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pkg = {}
        scripts = pkg.get("scripts") if isinstance(pkg.get("scripts"), dict) else {}
        deps = {
            **(pkg.get("dependencies") if isinstance(pkg.get("dependencies"), dict) else {}),
            **(pkg.get("devDependencies") if isinstance(pkg.get("devDependencies"), dict) else {}),
        }
        if "typecheck" in scripts:
            guards.append("npm run typecheck")
        elif (root / "tsconfig.json").is_file():
            guards.append("npx tsc --noEmit")
        if "lint" in scripts:
            guards.append("npm run lint")
        if "build" in scripts:
            guards.append("npm run build")
        if "vitest" in deps:
            test_commands.append({"runner": "vitest", "cmd": "npx vitest run --reporter=json", "format": "jest"})
        elif "jest" in deps:
            test_commands.append({"runner": "jest", "cmd": "npx jest --json", "format": "jest"})
        elif "test" in scripts:
            test_commands.append({"runner": "npm-test", "cmd": "npm test", "format": "auto"})
        if "playwright" in deps or "@playwright/test" in deps or (root / "playwright.config.ts").is_file():
            has_playwright = True
        if any(k in deps for k in ("openai", "@anthropic-ai/sdk", "@google/genai", "langchain", "@langchain/langgraph", "ai")):
            has_agent_code = True

    if (root / "pyproject.toml").is_file() or (root / "requirements.txt").is_file() or (root / "setup.py").is_file():
        languages.append("python")
        py_txt = ""
        for p in (root / "pyproject.toml", root / "requirements.txt"):
            if p.is_file():
                try:
                    py_txt += "\n" + p.read_text(encoding="utf-8", errors="replace").lower()
                except OSError:
                    pass
        if "ruff" in py_txt:
            guards.append("ruff check .")
        if "mypy" in py_txt:
            guards.append("mypy .")
        test_commands.append({"runner": "pytest", "cmd": "pytest -v", "format": "pytest"})
        if any(k in py_txt for k in ("openai", "anthropic", "google-genai", "langchain", "langgraph", "dspy", "litellm")):
            has_agent_code = True
        if "playwright" in py_txt:
            has_playwright = True

    if (root / "go.mod").is_file():
        languages.append("go")
        guards.append("go vet ./...")
        test_commands.append({"runner": "go-test", "cmd": "go test -json ./...", "format": "go"})

    if (root / "Cargo.toml").is_file():
        languages.append("rust")
        guards.append("cargo check")
        test_commands.append({"runner": "cargo-test", "cmd": "cargo test", "format": "cargo"})

    if (root / "Gemfile").is_file():
        languages.append("ruby")
        test_commands.append({"runner": "rspec", "cmd": "bundle exec rspec", "format": "auto"})

    # Discover candidate eval datasets / benchmark files (bounded depth 3 for <150ms speed)
    skip_dirs = {".git", "node_modules", ".venv", "venv", "dist", "build", "__pycache__", ".hill-climb", "target"}
    stack: list[tuple[Path, int]] = [(root, 0)]
    scanned = 0
    ext_seen: set[str] = set()
    while stack and scanned < 400:
        cur, depth = stack.pop()
        if depth > 3:
            continue
        try:
            entries = sorted(cur.iterdir(), key=lambda p: p.name)
        except OSError:
            continue
        for entry in entries:
            scanned += 1
            if entry.is_dir():
                if entry.name not in skip_dirs and not entry.name.startswith("."):
                    stack.append((entry, depth + 1))
                continue
            ext = entry.suffix.lower()
            if ext:
                ext_seen.add(ext)
            rel = str(entry.relative_to(root)).replace("\\", "/")
            low = entry.name.lower()
            if ext in (".jsonl", ".csv", ".json") and any(
                tok in rel.lower() for tok in ("eval", "bench", "case", "dataset", "golden", "fixture", "query", "queries", "prompt", "task")
            ):
                datasets.append(rel)
            if not has_agent_code and ext in (".py", ".ts", ".tsx") and any(
                tok in low for tok in ("agent", "prompt", "llm", "rag", "retriev", "eval")
            ):
                has_agent_code = True

    if "python" not in languages and ".py" in ext_seen:
        languages.append("python")
    if "typescript/javascript" not in languages and (".ts" in ext_seen or ".tsx" in ext_seen or ".js" in ext_seen):
        languages.append("typescript/javascript")
    if "go" not in languages and ".go" in ext_seen:
        languages.append("go")
    if "rust" not in languages and ".rs" in ext_seen:
        languages.append("rust")
    if "ruby" not in languages and ".rb" in ext_seen:
        languages.append("ruby")

    # Deduplicate guards while preserving order
    guards = list(dict.fromkeys(guards))
    recommended_kind = "ui" if has_playwright and not has_agent_code else ("agent" if has_agent_code else ("code" if test_commands else "prompt"))
    climb_py = ".hill-climb/engine/climb.py"
    blueprints: list[dict[str, Any]] = []

    if test_commands:
        tc = test_commands[0]
        g_flags = " ".join(f"--guard {shlex.quote(g)}" for g in guards[:2])
        blueprints.append({
            "id": "code-pass-rate",
            "kind": "code",
            "title": f"Maximize {tc['runner']} passing tests",
            "why": f"Uses universal {tc['format']} adapter directly on `{tc['cmd']}` with zero glue code.",
            "command": f"python3 {climb_py} init fix-suite --goal \"Pass all {tc['runner']} tests\" --check {shlex.quote(tc['cmd'])} --score-format {tc['format']} --direction max --prefer-simpler {g_flags}".strip(),
        })
    if datasets:
        ds = datasets[0]
        blueprints.append({
            "id": "forge-3split-dataset",
            "kind": "agent" if has_agent_code else "prompt",
            "title": f"Forge leakage-free 3-split harness from {ds}",
            "why": "Group-stratifies dataset into dev (50%), blind val (25%), and 0700 vault holdout (25%).",
            "command": f"python3 {climb_py} forge eval-climb --kind {'agent' if has_agent_code else 'prompt'} --dataset {shlex.quote(ds)} --apply",
        })
    if has_agent_code or not test_commands:
        blueprints.append({
            "id": "forge-agent-pareto",
            "kind": "agent",
            "title": "Optimize AI Agent (Success x Latency x Cost Pareto)",
            "why": "Scaffolds 3-split agent trajectory harness with 3D Pareto hypervolume and stage bottleneck telemetry.",
            "command": f"python3 {climb_py} forge agent-opt --kind agent --apply",
        })
    if has_playwright:
        blueprints.append({
            "id": "flow-ux-visual",
            "kind": "ui",
            "title": "Climb Interactive User Flows (flow-ux)",
            "why": "Runs Playwright capture + 6 deterministic UX guards + visual filmstrip judge.",
            "command": f"python3 {climb_py} forge ux-flow --kind ui --apply",
        })
    blueprints.append({
        "id": "forge-perf",
        "kind": "perf",
        "title": "Optimize Latency / Throughput / Cost",
        "why": "Scaffolds warm-up benchmark harness with Wilcoxon paired testing and auto min-gain.",
        "command": f"python3 {climb_py} forge perf-opt --kind perf --apply",
    })

    return {
        "directory": str(root),
        "languages": languages or ["generic"],
        "guards": guards,
        "test_commands": test_commands,
        "datasets": datasets[:25],
        "has_playwright": has_playwright,
        "has_agent_code": has_agent_code,
        "recommended_kind": recommended_kind,
        "blueprints": blueprints,
    }


def _load_dataset_rows(dataset_path: Path) -> list[dict[str, Any]]:
    suffix = dataset_path.suffix.lower()
    raw = dataset_path.read_text(encoding="utf-8", errors="replace")
    if suffix == ".jsonl":
        rows = []
        for idx, line in enumerate(raw.splitlines()):
            s = line.strip()
            if not s:
                continue
            obj = json.loads(s)
            if isinstance(obj, dict):
                obj.setdefault("id", f"case_{idx + 1}")
                rows.append(obj)
        return rows
    if suffix == ".csv":
        reader = csv.DictReader(raw.splitlines())
        rows = []
        for idx, row in enumerate(reader):
            d = dict(row)
            d.setdefault("id", f"case_{idx + 1}")
            rows.append(d)
        return rows
    # .json
    data = json.loads(raw)
    if isinstance(data, list):
        out = []
        for idx, item in enumerate(data):
            if isinstance(item, dict):
                item.setdefault("id", f"case_{idx + 1}")
                out.append(item)
        return out
    if isinstance(data, dict):
        for key in ("cases", "queries", "tasks", "flows", "examples", "items", "data"):
            val = data.get(key)
            if isinstance(val, list):
                out = []
                for idx, item in enumerate(val):
                    if isinstance(item, dict):
                        item.setdefault("id", f"case_{idx + 1}")
                        out.append(item)
                return out
    raise ValueError(f"Unsupported dataset structure in {dataset_path}")


def stratified_three_split(
    rows: list[dict[str, Any]],
    *,
    group_key: str | None = None,
    seed: str = "hillclimb-3split-v1",
) -> dict[str, Any]:
    """Deterministic group-stratified 50/25/25 split (dev/val/holdout) guaranteeing zero group leakage across splits."""
    if not rows:
        return {"dev": [], "val": [], "holdout": [], "group_key": None, "groups": 0, "leaked_groups": 0}

    detected_key = group_key
    if not detected_key:
        for cand in _GROUP_KEY_CANDIDATES:
            vals = {str(r.get(cand)).strip() for r in rows if r.get(cand) is not None and str(r.get(cand)).strip()}
            if len(vals) >= 3:
                detected_key = cand
                break

    buckets: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for idx, row in enumerate(rows):
        g = str(row.get(detected_key)).strip() if detected_key and row.get(detected_key) is not None else f"__row_{idx}"
        buckets[g].append(row)

    # Sort groups deterministically by hash(seed, group) and pack into dev (50%), val (25%), holdout (25%)
    ordered_groups = sorted(
        buckets.keys(),
        key=lambda g: (hashlib.sha256(f"{seed}:{g}".encode("utf-8")).hexdigest(), g),
    )
    dev: list[dict[str, Any]] = []
    val: list[dict[str, Any]] = []
    holdout: list[dict[str, Any]] = []
    dev_g: set[str] = set()
    val_g: set[str] = set()
    ho_g: set[str] = set()

    total = len(rows)
    target_dev = max(1, round(total * 0.50))
    target_val = max(1, round(total * 0.25))

    for g in ordered_groups:
        items = buckets[g]
        # Ensure holdout and val each get at least one group when >= 3 groups exist
        if len(ordered_groups) >= 3:
            if not ho_g and (len(dev) >= target_dev or len(dev_g) >= 1 and len(val_g) >= 1):
                holdout.extend(items); ho_g.add(g); continue
            if not val_g and len(dev_g) >= 1:
                val.extend(items); val_g.add(g); continue
        # Pick split furthest behind its target share
        rem_dev = target_dev - len(dev)
        rem_val = target_val - len(val)
        rem_ho = (total - target_dev - target_val) - len(holdout)
        if rem_dev >= rem_val and rem_dev >= rem_ho:
            dev.extend(items); dev_g.add(g)
        elif rem_val >= rem_ho:
            val.extend(items); val_g.add(g)
        else:
            holdout.extend(items); ho_g.add(g)

    leaked = len((dev_g & val_g) | (dev_g & ho_g) | (val_g & ho_g))
    return {
        "dev": dev,
        "val": val,
        "holdout": holdout,
        "group_key": detected_key,
        "groups": len(ordered_groups),
        "leaked_groups": leaked,
    }


def _starter_rows(kind: str) -> list[dict[str, Any]]:
    if kind == "agent":
        return [
            {"id": "a1", "domain": "billing", "stage": "tool_call", "input": "Refund duplicate invoice #104", "expected": "refund_issued"},
            {"id": "a2", "domain": "billing", "stage": "tool_call", "input": "Apply annual discount to renewal", "expected": "discount_applied"},
            {"id": "a3", "domain": "auth", "stage": "routing", "input": "Rotate expired OAuth token", "expected": "token_rotated"},
            {"id": "a4", "domain": "auth", "stage": "routing", "input": "Revoke compromised API key", "expected": "key_revoked"},
            {"id": "a5", "domain": "support", "stage": "synthesis", "input": "Summarize outage root cause", "expected": "summary_sent"},
            {"id": "a6", "domain": "support", "stage": "synthesis", "input": "Escalate P1 database deadlock", "expected": "incident_paged"},
            {"id": "a7", "domain": "search", "stage": "retrieval", "input": "Find SLA clause for enterprise tier", "expected": "doc_sla_ent"},
            {"id": "a8", "domain": "search", "stage": "retrieval", "input": "Look up webhook retry schedule", "expected": "doc_webhooks"},
        ]
    if kind == "perf":
        return [
            {"id": f"p{i}", "domain": f"workload_{i % 4}", "input": f"payload_size={100 * i}", "expected_max_ms": 50.0}
            for i in range(1, 9)
        ]
    return [
        {"id": "c1", "domain": "alpha", "input": "Case alpha 1", "expected": "ok"},
        {"id": "c2", "domain": "alpha", "input": "Case alpha 2", "expected": "ok"},
        {"id": "c3", "domain": "beta", "input": "Case beta 1", "expected": "ok"},
        {"id": "c4", "domain": "beta", "input": "Case beta 2", "expected": "ok"},
        {"id": "c5", "domain": "gamma", "input": "Case gamma 1", "expected": "ok"},
        {"id": "c6", "domain": "gamma", "input": "Case gamma 2", "expected": "ok"},
        {"id": "c7", "domain": "delta", "input": "Case delta 1", "expected": "ok"},
        {"id": "c8", "domain": "delta", "input": "Case delta 2", "expected": "ok"},
    ]


def _scorer_template(kind: str) -> str:
    if kind == "agent":
        return '''#!/usr/bin/env python3
"""Auto-forged 3-split AI Agent verifier (emits structured slice/stage/cost telemetry + 3D Pareto JSON)."""
from __future__ import annotations
import argparse, json, os, subprocess, sys, time
from pathlib import Path

def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--split", required=True, help="Path to JSONL split (dev/val/holdout)")
    p.add_argument("--candidate", help="Command reading one JSON case on stdin and printing JSON {output, cost_usd?, stage?}")
    p.add_argument("--blind", action="store_true", help="Suppress per-case identifiers for blind val/holdout")
    args = p.parse_args()

    rows = [json.loads(l) for l in Path(args.split).read_text(encoding="utf-8").splitlines() if l.strip()]
    if not rows:
        sys.stderr.write("Empty split\\n"); return 2
    prio = [x.strip() for x in os.environ.get("HILLCLIMB_PRIORITY_CASES", "").split(",") if x.strip()]
    if prio:
        rank = {cid: i for i, cid in enumerate(prio)}
        rows.sort(key=lambda r: rank.get(str(r.get("id", "")), len(rank)))

    passed = 0
    latencies: list[float] = []
    costs: list[float] = []
    for r in rows:
        cid = str(r.get("id") or "case")
        sl = str(r.get("domain") or r.get("slice") or r.get("category") or "default")
        stage = str(r.get("stage") or "eval")
        t0 = time.perf_counter()
        ok = False
        cost = 0.0
        err = None
        if args.candidate:
            proc = subprocess.run(args.candidate, shell=True, input=json.dumps(r), text=True, capture_output=True, timeout=60)
            ms = (time.perf_counter() - t0) * 1000.0
            if proc.returncode != 0:
                err = f"exit_{proc.returncode}"
            else:
                out_s = proc.stdout.strip()
                try:
                    resp = json.loads(out_s.splitlines()[-1]) if out_s else {}
                except ValueError:
                    resp = {"output": out_s}
                pred = resp.get("output", resp.get("prediction", out_s)) if isinstance(resp, dict) else resp
                cost = float(resp.get("cost_usd", 0.0)) if isinstance(resp, dict) else 0.0
                if isinstance(resp, dict) and resp.get("stage"):
                    stage = str(resp["stage"])
                ok = str(pred).strip().lower() == str(r.get("expected", "")).strip().lower()
                if not ok:
                    err = f"mismatch_{stage}"
        else:
            ms = (time.perf_counter() - t0) * 1000.0
            err = "no_candidate_configured"
        latencies.append(ms); costs.append(cost)
        if ok:
            passed += 1
        if not args.blind:
            print(json.dumps({
                "case_id": cid, "passed": ok, "score": 1.0 if ok else 0.0,
                "latency_ms": round(ms, 2), "cost_usd": round(cost, 6),
                "slice": sl, "stage": stage, "error_class": err,
            }))
    rate = round(passed / len(rows), 4)
    avg_ms = round(sum(latencies) / len(latencies), 2)
    avg_cost = round(sum(costs) / len(costs), 6)
    print(json.dumps({"success_rate": rate, "latency_ms": avg_ms, "cost_usd": avg_cost}))
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
'''
    return '''#!/usr/bin/env python3
"""Auto-forged 3-split verifier (fail-first priority aware, slice-tagged JSONL telemetry, blind-safe)."""
from __future__ import annotations
import argparse, json, os, subprocess, sys, time
from pathlib import Path

def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--split", required=True, help="Path to JSONL split (dev/val/holdout)")
    p.add_argument("--candidate", help="Command reading one JSON case on stdin and printing its answer")
    p.add_argument("--blind", action="store_true", help="Suppress per-case output for blind val/holdout")
    args = p.parse_args()

    rows = [json.loads(l) for l in Path(args.split).read_text(encoding="utf-8").splitlines() if l.strip()]
    if not rows:
        sys.stderr.write("Empty split\\n"); return 2
    prio = [x.strip() for x in os.environ.get("HILLCLIMB_PRIORITY_CASES", "").split(",") if x.strip()]
    if prio:
        rank = {cid: i for i, cid in enumerate(prio)}
        rows.sort(key=lambda r: rank.get(str(r.get("id", "")), len(rank)))

    passed = 0
    for r in rows:
        cid = str(r.get("id") or "case")
        sl = str(r.get("domain") or r.get("slice") or r.get("category") or "default")
        t0 = time.perf_counter()
        ok = False
        err = None
        if args.candidate:
            proc = subprocess.run(args.candidate, shell=True, input=json.dumps(r), text=True, capture_output=True, timeout=60)
            ms = (time.perf_counter() - t0) * 1000.0
            if proc.returncode != 0:
                err = f"exit_{proc.returncode}"
            else:
                pred = (proc.stdout or "").strip().splitlines()[-1] if (proc.stdout or "").strip() else ""
                ok = pred.strip().lower() == str(r.get("expected", "")).strip().lower()
                if not ok:
                    err = "wrong_answer"
        else:
            ms = (time.perf_counter() - t0) * 1000.0
            err = "no_candidate_configured"
        if ok:
            passed += 1
        if not args.blind:
            print(json.dumps({
                "case_id": cid, "passed": ok, "score": 1.0 if ok else 0.0,
                "latency_ms": round(ms, 2), "slice": sl, "error_class": err,
            }))
    print(round(passed / len(rows), 4))
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
'''


def forge_climb(
    repo_root: Path,
    *,
    name: str,
    kind: str = "auto",
    goal: str | None = None,
    dataset: str | None = None,
    group_key: str | None = None,
    candidate_cmd: str | None = None,
    vault_dir: str | None = None,
    apply: bool = False,
) -> dict[str, Any]:
    """Scaffold a hardened 3-split (dev / blind val / 0700 vault holdout) climb harness and emit its exact init command."""
    root = Path(repo_root).resolve()
    info = discover_repo(root)
    eff_kind = info["recommended_kind"] if kind == "auto" else kind
    if eff_kind not in _KIND_SPECS:
        raise ValueError(f"Unknown forge kind {eff_kind!r}; choose from auto, {', '.join(sorted(_KIND_SPECS))}")
    spec = _KIND_SPECS[eff_kind]

    if dataset:
        ds_path = (root / dataset).resolve() if not Path(dataset).is_absolute() else Path(dataset).resolve()
        if not ds_path.is_file():
            raise FileNotFoundError(f"Dataset not found: {ds_path}")
        rows = _load_dataset_rows(ds_path)
    else:
        rows = _starter_rows(eff_kind)

    split = stratified_three_split(rows, group_key=group_key)
    climb_dir = root / ".hill-climb" / name
    vault_base = Path(vault_dir).expanduser().resolve() if vault_dir else (Path.home() / ".hill-climb-vaults" / f"{root.name}-{name}")
    scorer_rel = f".hill-climb/{name}/forged_eval.py"
    dev_rel = f".hill-climb/{name}/dev.jsonl"
    val_rel = f".hill-climb/{name}/val.jsonl"
    holdout_abs = vault_base / "holdout.jsonl"

    files_written: list[str] = []
    if apply:
        climb_dir.mkdir(parents=True, exist_ok=True)
        vault_base.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(vault_base, stat.S_IRWXU)
        except OSError:
            pass
        scorer_path = root / scorer_rel
        scorer_path.write_text(_scorer_template(eff_kind), encoding="utf-8")
        try:
            os.chmod(scorer_path, 0o755)
        except OSError:
            pass
        (root / dev_rel).write_text("\n".join(json.dumps(r) for r in split["dev"]) + "\n", encoding="utf-8")
        (root / val_rel).write_text("\n".join(json.dumps(r) for r in split["val"]) + "\n", encoding="utf-8")
        holdout_abs.write_text("\n".join(json.dumps(r) for r in split["holdout"]) + "\n", encoding="utf-8")
        try:
            os.chmod(holdout_abs, 0o600)
        except OSError:
            pass
        files_written = [scorer_rel, dev_rel, val_rel, str(holdout_abs)]

    cand_arg = f" --candidate {shlex.quote(candidate_cmd)}" if candidate_cmd else ""
    check_cmd = f"python3 {shlex.quote(scorer_rel)} --split {shlex.quote(dev_rel)}{cand_arg}"
    val_cmd = f"python3 {shlex.quote(scorer_rel)} --split {shlex.quote(val_rel)} --blind{cand_arg}"
    holdout_cmd = f"python3 {shlex.quote(scorer_rel)} --split {shlex.quote(str(holdout_abs))} --blind{cand_arg}"

    eff_goal = goal or f"Improve {spec['title']} on {root.name}"
    init_parts = [
        "python3", ".hill-climb/engine/climb.py", "init", name,
        "--goal", shlex.quote(eff_goal),
        "--check", shlex.quote(check_cmd),
        "--val", shlex.quote(val_cmd),
        "--select-on", "min",
        "--holdout", shlex.quote(holdout_cmd),
        "--holdout-vault", shlex.quote(str(vault_base)),
        "--holdout-budget", "10",
        "--thresholdout",
        "--lock", shlex.quote(scorer_rel),
        "--lock", shlex.quote(dev_rel),
        "--lock", shlex.quote(val_rel),
    ]
    if spec["objectives"]:
        init_parts.extend(["--objectives", shlex.quote(spec["objectives"])])
    else:
        init_parts.extend(["--direction", spec["direction"]])
        if spec["stat_test"]:
            init_parts.extend(["--stat-test", spec["stat_test"]])
    if spec["prefer_simpler"]:
        init_parts.append("--prefer-simpler")
    for g in info["guards"][:2]:
        init_parts.extend(["--guard", shlex.quote(g)])

    return {
        "name": name,
        "kind": eff_kind,
        "title": spec["title"],
        "applied": apply,
        "split_counts": {
            "dev": len(split["dev"]),
            "val": len(split["val"]),
            "holdout": len(split["holdout"]),
            "group_key": split["group_key"],
            "groups": split["groups"],
            "leaked_groups": split["leaked_groups"],
        },
        "vault_dir": str(vault_base),
        "files_written": files_written,
        "guards": info["guards"][:2],
        "check": check_cmd,
        "val": val_cmd,
        "holdout": holdout_cmd,
        "init_command": " ".join(init_parts),
    }
