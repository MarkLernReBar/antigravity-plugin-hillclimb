"""Automated failure autopsy (Pareto buckets, stubborn/flaky cases) & race complementarity."""

from __future__ import annotations

import json
import re
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

_DOMAIN_CASE_RE = re.compile(r"^\s*([A-Za-z0-9][A-Za-z0-9._-]{2,80})\s*:\s*(.+?)\s*$")
_STATUS_PREFIX_RE = re.compile(
    r"^\s*(PASS|PASSED|FAIL|FAILED|ERROR|SKIP|SKIPPED|OK|MISS|✓|✔|✗|✘)\s+([A-Za-z0-9_./:-]{2,80})(?:\s*[:|-]\s*(.*))?$",
    re.IGNORECASE,
)
_BRACKET_LABEL_RE = re.compile(r"\[([A-Za-z0-9_.-]+)\]\s*$")
_SUMMARY_SKIP_PREFIXES = (
    "split=",
    "total=",
    "overall",
    "summary",
    "score=",
    "passed=",
    "failed=",
    "step ",
    "lane ",
)


def _normalize_bucket(status: str, detail: str) -> str:
    low = detail.lower().strip()
    if status == "fail":
        if "pages=0" in low:
            return "unreachable_site (pages=0)"
        if "no_mx" in low or "null_mx" in low:
            return "no_mx"
        if "timeout" in low or "timed out" in low:
            return "timeout"
        if "403" in low or "cloudflare" in low or "blocked" in low or "429" in low:
            return "blocked_or_rate_limited"
        if "miss" in low:
            m = re.search(r"miss\s*\(([^)]+)\)", low)
            if m:
                inner = re.sub(r"\d+", "N", m.group(1))
                return f"miss ({inner})"
            return "miss"
        # Collapse numbers and long details into a clean failure signature
        sig = re.sub(r"\b\d+(?:\.\d+)?\b", "N", detail.strip())
        return sig[:60]
    if status == "partial":
        bm = _BRACKET_LABEL_RE.search(detail)
        if bm:
            return f"partial [{bm.group(1)}]"
        return "partial"
    return "pass"


def parse_case_outcomes(text: str) -> dict[str, dict[str, str]]:
    """Parse per-case pass/partial/fail outcomes from check stdout (`best.txt` / `last.txt`)."""
    cases: dict[str, dict[str, str]] = {}
    for raw_line in (text or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        low = line.lower()
        if any(low.startswith(p) for p in _SUMMARY_SKIP_PREFIXES):
            continue
        # Bare numeric score line
        try:
            float(line)
            continue
        except ValueError:
            pass

        m_pref = _STATUS_PREFIX_RE.match(line)
        if m_pref:
            tok = m_pref.group(1).upper()
            cid = m_pref.group(2)
            detail = (m_pref.group(3) or "").strip()
            if tok in ("SKIP", "SKIPPED"):
                continue
            status = "pass" if tok in ("PASS", "PASSED", "OK", "✓", "✔") else "fail"
            cases[cid] = {
                "id": cid,
                "status": status,
                "bucket": _normalize_bucket(status, detail or tok.lower()),
                "detail": detail or line,
            }
            continue

        m_dom = _DOMAIN_CASE_RE.match(line)
        if m_dom:
            cid = m_dom.group(1)
            detail = m_dom.group(2)
            dlow = detail.lower()
            if cid.lower() in ("split", "output", "log", "notes", "error", "warning", "hint", "info"):
                continue
            if "no_mx" in dlow:
                continue
            bm = _BRACKET_LABEL_RE.search(detail)
            label = bm.group(1).lower() if bm else ""
            if label in ("verified", "published_exact", "pattern_verified", "pass", "ok"):
                status = "pass"
            elif label in ("held_catch_all", "catch_all", "catchall", "partial", "unverified"):
                status = "partial"
            elif dlow.startswith("miss") or "fail" in dlow or "error" in dlow or "timeout" in dlow:
                status = "fail"
            elif label:
                status = "pass"
            else:
                continue
            cases[cid] = {
                "id": cid,
                "status": status,
                "bucket": _normalize_bucket(status, detail),
                "detail": detail,
            }
    return cases


def _load_flaky_and_history(folder: Path) -> tuple[set[str], set[str]]:
    """Return (flaky_ids, ever_passed_ids) from telemetry cases.jsonl if present."""
    flaky: set[str] = set()
    ever_passed: set[str] = set()
    cases_file = folder / "cases.jsonl"
    if not cases_file.is_file():
        return flaky, ever_passed
    by_case: dict[str, set[str]] = defaultdict(set)
    try:
        for line in cases_file.read_text(errors="replace").splitlines():
            if not line.strip():
                continue
            row = json.loads(line)
            cid = str(row.get("case") or row.get("id") or "").strip()
            if not cid:
                continue
            st = str(row.get("status") or ("pass" if row.get("passed") else "fail")).lower()
            by_case[cid].add(st)
            if st == "pass":
                ever_passed.add(cid)
    except (OSError, ValueError):
        return flaky, ever_passed
    for cid, states in by_case.items():
        if len(states) > 1:
            flaky.add(cid)
    return flaky, ever_passed


def _slugify_lane(bucket: str, idx: int) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", bucket.lower()).strip("-")[:20].strip("-")
    return f"lane-{slug or f'b{idx + 1}'}"


def diagnose_climb(folder: Path, card: dict[str, Any], log: list[dict[str, Any]]) -> dict[str, Any]:
    """Build a structured Pareto failure autopsy + 3 orthogonal race lane briefs from best.txt."""
    best_path = folder / "best.txt"
    text = best_path.read_text(errors="replace") if best_path.is_file() else ""
    cases = parse_case_outcomes(text)
    flaky_ids, ever_passed = _load_flaky_and_history(folder)

    passed = [c for c in cases.values() if c["status"] == "pass"]
    partial = [c for c in cases.values() if c["status"] == "partial"]
    failed = [c for c in cases.values() if c["status"] == "fail"]
    non_pass = failed + partial

    bucket_groups: dict[str, list[dict[str, str]]] = defaultdict(list)
    for item in non_pass:
        bucket_groups[item["bucket"]].append(item)

    total_non_pass = max(1, len(non_pass))
    buckets = []
    for bucket, members in sorted(bucket_groups.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        buckets.append({
            "bucket": bucket,
            "count": len(members),
            "share_pct": round(100.0 * len(members) / total_non_pass, 1),
            "sample_ids": [m["id"] for m in members[:5]],
        })

    stubborn = [c["id"] for c in failed if c["id"] not in ever_passed]
    flaky_present = sorted(cid for cid in flaky_ids if cid in cases)

    lane_suggestions = []
    used_names: set[str] = set()
    for idx, b in enumerate(buckets[:3]):
        lname = _slugify_lane(b["bucket"], idx)
        while lname in used_names:
            lname = f"{lname}-{idx + 1}"
        used_names.add(lname)
        lane_suggestions.append({
            "lane": lname,
            "bucket": b["bucket"],
            "count": b["count"],
            "share_pct": b["share_pct"],
            "target_cases": b["sample_ids"],
            "brief": f"Fix '{b['bucket']}' ({b['count']} cases, {b['share_pct']}% of remaining gap): {', '.join(b['sample_ids'][:3])}",
        })

    race_cmd = None
    if len(lane_suggestions) >= 2:
        names = " ".join(s["lane"] for s in lane_suggestions)
        race_cmd = f"climb.py race start {names} --name {card['name']}"
    elif len(lane_suggestions) == 1:
        race_cmd = f"climb.py race start {lane_suggestions[0]['lane']} --name {card['name']}"

    steps = [r for r in log if r.get("kind") == "step"]
    timed = [float(r["seconds"]) for r in steps if isinstance(r.get("seconds"), (int, float)) and not r.get("from_cache")]
    avg_sec = round(sum(timed) / len(timed), 1) if timed else 0.0

    return {
        "climb": card["name"],
        "best_score": card["best"]["score"],
        "target": card.get("target"),
        "avg_step_seconds": avg_sec,
        "total_cases": len(cases),
        "pass_count": len(passed),
        "partial_count": len(partial),
        "fail_count": len(failed),
        "buckets": buckets,
        "stubborn_cases": stubborn[:15],
        "flaky_cases": flaky_present[:15],
        "lane_suggestions": lane_suggestions,
        "race_cmd": race_cmd,
    }


def analyze_race_complementarity(folder: Path, card: dict[str, Any], lanes: list[dict[str, Any]]) -> dict[str, Any]:
    """Compare each checked race lane's per-case outcomes against best.txt and across lanes."""
    best_path = folder / "best.txt"
    best_cases = parse_case_outcomes(best_path.read_text(errors="replace") if best_path.is_file() else "")
    rank = {"fail": 0, "partial": 1, "pass": 2}

    per_lane: dict[str, dict[str, Any]] = {}
    for meta in lanes:
        lane = meta.get("lane")
        if not lane or meta.get("status") not in ("checked", "winner", "promoted"):
            continue
        last_path = folder / "lanes" / lane / "last.txt"
        if not last_path.is_file():
            continue
        lane_cases = parse_case_outcomes(last_path.read_text(errors="replace"))
        fixed = []
        regressed = []
        for cid, linfo in lane_cases.items():
            binfo = best_cases.get(cid)
            if not binfo:
                continue
            lr = rank.get(linfo["status"], 0)
            br = rank.get(binfo["status"], 0)
            if lr > br:
                fixed.append(cid)
            elif lr < br:
                regressed.append(cid)
        per_lane[lane] = {
            "fixed": sorted(fixed),
            "regressed": sorted(regressed),
        }

    graft_pairs = []
    lane_names = sorted(per_lane.keys())
    for i in range(len(lane_names)):
        for j in range(i + 1, len(lane_names)):
            la, lb = lane_names[i], lane_names[j]
            fa = set(per_lane[la]["fixed"])
            fb = set(per_lane[lb]["fixed"])
            only_a = sorted(fa - fb)
            only_b = sorted(fb - fa)
            if only_a and only_b:
                graft_pairs.append({
                    "lane_a": la,
                    "lane_b": lb,
                    "unique_a": only_a,
                    "unique_b": only_b,
                    "combined_fixes": len(fa | fb),
                    "command": f"climb.py race graft {la} {lb} --name {card['name']}",
                })
    graft_pairs.sort(key=lambda g: -g["combined_fixes"])
    return {"lanes": per_lane, "graft_pairs": graft_pairs}
