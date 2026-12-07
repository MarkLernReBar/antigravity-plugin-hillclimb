"""MAP-Elites behavioral archive, complexity metrics, and complementary race grafting."""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

from hc import stats as hc_stats

_REGEX_RE = re.compile(
    r"\b(?:re\.(?:compile|search|match|findall|fullmatch|sub|finditer)\s*\(|new\s+RegExp\s*\()"
)
_TEST_FILE_RE = re.compile(r"(?:^|/)(?:tests?|specs?|fixtures?|__tests__)/|(?:_test|\.test|\.spec)\.", re.I)
_COMPILED_RE = re.compile(
    r"(?:^|/)(?:dist|build|out|\.next|vendor|node_modules)/|\.(?:min|bundle)\.(?:js|mjs|cjs|css)$|\.map$",
    re.I,
)
_ARCHIVE_FILE = "archive.json"


def _norm_rel(path: str) -> str:
    norm = path.replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    return norm.lstrip("/")


def _is_locked_path(rel_path: str, locked: list[str]) -> bool:
    norm = _norm_rel(rel_path)
    for item in locked or []:
        l_norm = _norm_rel(item).rstrip("/")
        if l_norm and (norm == l_norm or norm.startswith(l_norm + "/")):
            return True
    return False


def _is_prod_file(rel_path: str, locked: list[str]) -> bool:
    norm = _norm_rel(rel_path)
    if not norm or norm.startswith(".hill-climb/") or norm.startswith(".git/"):
        return False
    if _is_locked_path(norm, locked):
        return False
    if _TEST_FILE_RE.search(norm) or _COMPILED_RE.search(norm):
        return False
    return True


def _git_output(args: list[str], cwd: Path, env: dict[str, str] | None = None, check: bool = True) -> str:
    res = subprocess.run(["git", *args], cwd=str(cwd), env=env, capture_output=True, text=True)
    if check and res.returncode != 0:
        raise RuntimeError(res.stderr.strip() or res.stdout.strip() or f"git {' '.join(args)} failed")
    return res.stdout


def _candidate_prod_files(root: Path, locked: list[str], git_ref: str | None = None, start_commit: str | None = None) -> list[str]:
    if git_ref:
        raw = _git_output(["ls-tree", "-r", "--name-only", git_ref], root, check=False)
        tracked = [ln.strip() for ln in raw.splitlines() if ln.strip()]
    else:
        raw_t = _git_output(["ls-files"], root, check=False)
        raw_u = _git_output(["ls-files", "--others", "--exclude-standard"], root, check=False)
        tracked = list(dict.fromkeys([ln.strip() for ln in (raw_t + "\n" + raw_u).splitlines() if ln.strip()]))
    prod = [p for p in tracked if _is_prod_file(p, locked)]
    # In large repos, scope complexity niche measurement to files modified in the climb so edits move niches cleanly.
    if len(prod) > 25:
        touched: set[str] = set()
        if start_commit:
            diff_ref = git_ref or "HEAD"
            d1 = _git_output(["diff", "--name-only", f"{start_commit}..{diff_ref}"], root, check=False)
            touched.update(ln.strip() for ln in d1.splitlines() if ln.strip())
        if git_ref is None:
            d2 = _git_output(["diff", "--name-only"], root, check=False)
            d3 = _git_output(["diff", "--cached", "--name-only"], root, check=False)
            d4 = _git_output(["ls-files", "--others", "--exclude-standard"], root, check=False)
            for chunk in (d2, d3, d4):
                touched.update(ln.strip() for ln in chunk.splitlines() if ln.strip())
        scoped = [p for p in sorted(touched) if _is_prod_file(p, locked)]
        if scoped:
            return scoped
    return sorted(prod)


def measure_complexity(
    root: Path,
    locked: list[str] | None = None,
    git_ref: str | None = None,
    start_commit: str | None = None,
) -> dict[str, int]:
    """Measure production LOC (including non-empty/comment lines) and regex count."""
    files = _candidate_prod_files(root, locked or [], git_ref=git_ref, start_commit=start_commit)
    total_lines = 0
    total_nonblank = 0
    total_regexes = 0
    for rel in files:
        text = ""
        if git_ref:
            res = subprocess.run(["git", "show", f"{git_ref}:{rel}"], cwd=str(root), capture_output=True)
            if res.returncode != 0 or len(res.stdout) > 2_000_000:
                continue
            text = res.stdout.decode("utf-8", errors="replace")
        else:
            p = root / rel
            if not p.is_file():
                continue
            try:
                if p.stat().st_size > 2_000_000:
                    continue
                text = p.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
        lines = text.splitlines()
        total_lines += len(lines)
        total_nonblank += sum(1 for ln in lines if ln.strip())
        total_regexes += len(_REGEX_RE.findall(text))
    return {
        "files": len(files),
        "lines": total_lines,
        "nonblank_lines": total_nonblank,
        "regexes": total_regexes,
    }


def complexity_bucket(lines: int) -> str:
    if lines <= 10:
        return "compact"
    if lines <= 35:
        return "moderate"
    if lines <= 120:
        return "large"
    return "xlarge"


def describe_niche(
    complexity: dict[str, int],
    output_text: str = "",
    direction: str = "max",
) -> tuple[str, dict[str, Any]]:
    """Compute a deterministic MAP-Elites behavioral niche key from complexity & pass profile."""
    bucket = complexity_bucket(int(complexity.get("lines", 0)))
    case_scores = hc_stats.parse_case_scores(output_text or "")
    pass_sig = None
    if len(case_scores) >= 2:
        # Distinguish behavioral regimes when multiple cases exist with mixed pass/fail profiles.
        if direction == "min":
            vals = list(case_scores.values())
            if any(v <= 0 for v in vals) and any(v > 0 for v in vals):
                passed_names = sorted(k for k, v in case_scores.items() if v <= 0)
                failed_names = sorted(k for k, v in case_scores.items() if v > 0)
            elif max(vals) - min(vals) > 1e-9:
                mid = (min(vals) + max(vals)) / 2.0
                passed_names = sorted(k for k, v in case_scores.items() if v <= mid)
                failed_names = sorted(k for k, v in case_scores.items() if v > mid)
            else:
                passed_names, failed_names = [], []
        else:
            passed_names = sorted(k for k, v in case_scores.items() if v > 0)
            failed_names = sorted(k for k, v in case_scores.items() if v <= 0)
        if passed_names and failed_names:
            digest = hashlib.sha1(",".join(passed_names).encode("utf-8")).hexdigest()[:6]
            pass_sig = f"{len(passed_names)}of{len(case_scores)}-{digest}"
    cell_key = f"{bucket}:{pass_sig}" if pass_sig else bucket
    descriptor = {
        "bucket": bucket,
        "lines": int(complexity.get("lines", 0)),
        "regexes": int(complexity.get("regexes", 0)),
        "files": int(complexity.get("files", 0)),
        "pass_signature": pass_sig,
    }
    return cell_key, descriptor


def snapshot_working_tree(root: Path, climb_name: str, cell_key: str, idea: str) -> tuple[str, str]:
    """Capture current working tree as a git tree + pinned commit ref without altering main index."""
    with tempfile.TemporaryDirectory() as tmp_dir:
        idx_file = Path(tmp_dir) / "index"
        env = {**os.environ, "GIT_INDEX_FILE": str(idx_file)}
        _git_output(["read-tree", "HEAD"], root, env=env)
        _git_output(["add", "-A"], root, env=env)
        tree_sha = _git_output(["write-tree"], root, env=env).strip()
    head_sha = _git_output(["rev-parse", "HEAD"], root).strip()
    msg = f"hillclimb-archive({climb_name}): [{cell_key}] {idea[:120]}"
    commit_sha = _git_output(
        ["commit-tree", tree_sha, "-p", head_sha, "-m", msg],
        root,
    ).strip()
    safe_cell = re.sub(r"[^A-Za-z0-9._-]", "_", cell_key)[:64]
    ref_name = f"refs/hillclimb/{climb_name}/archive/{safe_cell}"
    _git_output(["update-ref", ref_name, commit_sha], root)
    return tree_sha, commit_sha


def load_archive(folder: Path) -> dict[str, Any]:
    path = folder / _ARCHIVE_FILE
    if not path.is_file():
        return {"cells": {}, "updated_at": None}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("cells"), dict):
            return data
    except (OSError, ValueError):
        pass
    return {"cells": {}, "updated_at": None}


def save_archive(folder: Path, data: dict[str, Any]) -> Path:
    data["updated_at"] = time.time()
    path = folder / _ARCHIVE_FILE
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    return path


def _score_is_better(new_score: float, old_score: float, direction: str) -> bool:
    if direction == "min":
        return new_score < old_score - 1e-12
    return new_score > old_score + 1e-12


def record_archive_candidate(
    folder: Path,
    root: Path,
    card: dict[str, Any],
    *,
    score: float,
    step: int,
    idea: str,
    output_text: str = "",
    from_head: bool = False,
) -> dict[str, Any]:
    """Insert candidate into its MAP-Elites cell if empty or strictly better in that niche."""
    archive = load_archive(folder)
    cells = archive.setdefault("cells", {})
    locked = card.get("lock") or []
    start_commit = card.get("start_commit")
    comp = measure_complexity(
        root,
        locked=locked,
        git_ref="HEAD" if from_head else None,
        start_commit=start_commit,
    )
    direction = card.get("direction") or "max"
    cell_key, desc = describe_niche(comp, output_text, direction=direction)
    existing = cells.get(cell_key)
    should_store = existing is None or _score_is_better(score, float(existing.get("score", 0.0)), direction)
    if not should_store:
        return {"stored": False, "cell": cell_key, "total_cells": len(cells)}
    if from_head:
        commit_sha = _git_output(["rev-parse", "HEAD"], root).strip()
        tree_sha = _git_output(["rev-parse", "HEAD^{tree}"], root).strip()
        safe_cell = re.sub(r"[^A-Za-z0-9._-]", "_", cell_key)[:64]
        _git_output(["update-ref", f"refs/hillclimb/{card['name']}/archive/{safe_cell}", commit_sha], root)
    else:
        tree_sha, commit_sha = snapshot_working_tree(root, card["name"], cell_key, idea)
    entry = {
        "cell": cell_key,
        "score": float(score),
        "step": int(step),
        "idea": idea,
        "tree": tree_sha,
        "commit": commit_sha,
        "complexity": desc,
        "recorded_at": time.time(),
    }
    cells[cell_key] = entry
    save_archive(folder, archive)
    return {"stored": True, "cell": cell_key, "entry": entry, "total_cells": len(cells)}


def measure_diff_complexity(root: Path, locked: list[str] | None = None) -> tuple[dict[str, int], dict[str, int]]:
    """Measure (before_HEAD, after_working_tree) complexity over the exact identical set of changed prod files."""
    d_mod = _git_output(["diff", "--name-only", "HEAD"], root, check=False)
    d_untracked = _git_output(["ls-files", "--others", "--exclude-standard"], root, check=False)
    changed = sorted({ln.strip() for ln in (d_mod + "\n" + d_untracked).splitlines() if ln.strip()})
    prod = [p for p in changed if _is_prod_file(p, locked or [])]

    before = {"files": len(prod), "lines": 0, "nonblank_lines": 0, "regexes": 0}
    after = {"files": len(prod), "lines": 0, "nonblank_lines": 0, "regexes": 0}
    for rel in prod:
        res = subprocess.run(["git", "show", f"HEAD:{rel}"], cwd=str(root), capture_output=True)
        if res.returncode == 0 and len(res.stdout) <= 2_000_000:
            b_txt = res.stdout.decode("utf-8", errors="replace")
            b_lines = b_txt.splitlines()
            before["lines"] += len(b_lines)
            before["nonblank_lines"] += sum(1 for ln in b_lines if ln.strip())
            before["regexes"] += len(_REGEX_RE.findall(b_txt))
        p = root / rel
        if p.is_file():
            try:
                if p.stat().st_size <= 2_000_000:
                    a_txt = p.read_text(encoding="utf-8", errors="replace")
                    a_lines = a_txt.splitlines()
                    after["lines"] += len(a_lines)
                    after["nonblank_lines"] += sum(1 for ln in a_lines if ln.strip())
                    after["regexes"] += len(_REGEX_RE.findall(a_txt))
            except OSError:
                pass
    return before, after


def is_strictly_simpler(before: dict[str, int], after: dict[str, int]) -> bool:
    """Return True iff after has strictly fewer lines or regexes and does not worsen either."""
    b_lines, a_lines = int(before.get("lines", 0)), int(after.get("lines", 0))
    b_reg, a_reg = int(before.get("regexes", 0)), int(after.get("regexes", 0))
    return (a_lines <= b_lines and a_reg <= b_reg) and (a_lines < b_lines or a_reg < b_reg)


def analyze_complementarity(
    base_text: str,
    text_a: str,
    text_b: str,
    direction: str = "max",
) -> dict[str, Any]:
    """Compare per-case scores of two candidate lanes to identify complementary gains."""
    base = hc_stats.parse_case_scores(base_text or "")
    sa = hc_stats.parse_case_scores(text_a or "")
    sb = hc_stats.parse_case_scores(text_b or "")
    keys = sorted(set(sa.keys()) | set(sb.keys()))
    only_a: list[str] = []
    only_b: list[str] = []
    both: list[str] = []
    for k in keys:
        b0 = base.get(k, 0.0)
        va = sa.get(k, b0)
        vb = sb.get(k, b0)
        imp_a = (va > b0 + 1e-12) if direction == "max" else (va < b0 - 1e-12)
        imp_b = (vb > b0 + 1e-12) if direction == "max" else (vb < b0 - 1e-12)
        if imp_a and not imp_b:
            only_a.append(k)
        elif imp_b and not imp_a:
            only_b.append(k)
        elif imp_a and imp_b:
            both.append(k)
    return {
        "only_a": only_a,
        "only_b": only_b,
        "both": both,
        "complementary": bool(only_a and only_b),
        "combined_improved": len(only_a) + len(only_b) + len(both),
    }
