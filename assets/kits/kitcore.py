#!/usr/bin/env python3
"""Shared scoring core for the six Hill Climb starter kits.

Standard library only. No model, network, or third-party dependency.

Contract
--------
A kit is a manifest plus a candidate result stream. The candidate prints one
JSON object per line (JSONL) or a JSON array. The adapter validates the result
stream against the manifest, computes the kit's primary metric, and prints the
score as the last line of stdout. Data problems exit 2; candidate failures exit
3; usage errors exit 4. Guards exit 0 when they pass and 1 when they fail.

The kit-specific functions below are deliberately small. A project replaces the
sample manifest and fixtures with its own real cases; the adapter never assumes
the sample contents.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True

EXIT_OK = 0
EXIT_GUARD_FAIL = 1
EXIT_INVALID = 2
EXIT_CANDIDATE = 3
EXIT_USAGE = 4

KIT_IDS = ("correctness", "latency-cost", "retrieval", "agent-outcomes", "tuning", "flow-ux")


class Invalid(Exception):
    """A data or contract problem. The score is not trustworthy."""

    def __init__(self, message: str, code: int = EXIT_INVALID):
        super().__init__(message)
        self.code = code


def require(condition: bool, message: str, code: int = EXIT_INVALID) -> None:
    if not condition:
        raise Invalid(message, code)


def load_json(path: str | Path) -> object:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except FileNotFoundError:
        raise Invalid(f"missing file: {path}")
    except json.JSONDecodeError as error:
        raise Invalid(f"invalid JSON in {path}: {error}")
    except OSError as error:
        raise Invalid(f"cannot read {path}: {error}")


def load_rows(path: str | Path) -> list[dict]:
    try:
        text = Path(path).read_text(encoding="utf-8")
    except FileNotFoundError:
        raise Invalid(f"missing file: {path}")
    except UnicodeDecodeError as error:
        raise Invalid(f"invalid UTF-8 in {path}: {error}")
    except OSError as error:
        raise Invalid(f"cannot read {path}: {error}")
    return parse_rows_text(text, source=str(path))


def parse_rows_text(text: str, source: str = "candidate") -> list[dict]:
    stripped = text.strip()
    if not stripped:
        raise Invalid(f"{source} produced no results")
    if stripped.startswith("["):
        try:
            parsed = json.loads(stripped)
        except json.JSONDecodeError as error:
            raise Invalid(f"{source} is not valid JSON: {error}")
        require(isinstance(parsed, list), f"{source} must be a JSON array or JSONL")
        rows = parsed
    else:
        rows = []
        for number, line in enumerate(stripped.splitlines(), 1):
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError as error:
                raise Invalid(f"{source} line {number} is not valid JSON: {error}")
            rows.append(row)
    require(isinstance(rows, list) and rows, f"{source} produced no result rows")
    for index, row in enumerate(rows):
        require(isinstance(row, dict), f"{source} row {index + 1} must be a JSON object")
    return rows


def run_candidate(command: str, timeout: float, cwd: str) -> tuple[str, str]:
    try:
        completed = subprocess.run(
            command,
            shell=True,
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired:
        raise Invalid(f"candidate exceeded {timeout:g}s", EXIT_CANDIDATE)
    except OSError as error:
        raise Invalid(f"candidate could not start: {error}", EXIT_CANDIDATE)
    if completed.returncode != 0:
        detail = (completed.stderr or "").strip()[-2000:]
        raise Invalid(
            f"candidate exited {completed.returncode}" + (f": {detail}" if detail else ""),
            EXIT_CANDIDATE,
        )
    return completed.stdout, completed.stderr or ""


def read_rows(args: argparse.Namespace) -> list[dict]:
    if args.results and args.candidate:
        raise Invalid("use --results or --candidate, not both", EXIT_USAGE)
    if args.results:
        return load_rows(args.results)
    if args.candidate:
        stdout, stderr = run_candidate(args.candidate, args.timeout, args.cwd)
        if stderr.strip():
            print(stderr.strip(), file=sys.stderr)
        return parse_rows_text(stdout, source="candidate")
    raise Invalid("provide --results or --candidate", EXIT_USAGE)


def is_finite_number(value: object) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def assert_finite(value: object, path: str) -> None:
    if isinstance(value, bool):
        return
    if isinstance(value, (int, float)):
        require(math.isfinite(value), f"{path}: non-finite number")
        return
    if isinstance(value, dict):
        for key, item in value.items():
            assert_finite(item, f"{path}.{key}")
        return
    if isinstance(value, list):
        for index, item in enumerate(value):
            assert_finite(item, f"{path}[{index}]")


def deep_equal(expected: object, actual: object, tolerance: object = None) -> bool:
    if isinstance(expected, bool) or isinstance(actual, bool):
        return type(expected) is type(actual) and expected == actual
    if isinstance(expected, (int, float)) and isinstance(actual, (int, float)):
        if not math.isfinite(expected) or not math.isfinite(actual):
            return False
        if isinstance(tolerance, (int, float)) and not isinstance(tolerance, bool):
            return abs(expected - actual) <= tolerance
        return expected == actual
    if isinstance(expected, dict) and isinstance(actual, dict):
        if set(expected) != set(actual):
            return False
        return all(deep_equal(expected[key], actual[key], tolerance) for key in expected)
    if isinstance(expected, list) and isinstance(actual, list):
        if len(expected) != len(actual):
            return False
        return all(deep_equal(a, b, tolerance) for a, b in zip(expected, actual))
    return type(expected) is type(actual) and expected == actual


def nearest_rank_p95(values: list[float]) -> float:
    require(values, "cannot compute p95 without observations")
    ordered = sorted(float(value) for value in values)
    rank = math.ceil(0.95 * len(ordered))
    return ordered[max(rank, 1) - 1]


def mean(values: list[float]) -> float:
    require(values, "cannot compute a mean without observations")
    return sum(values) / len(values)


def format_number(value: float) -> str:
    if isinstance(value, int):
        return str(value)
    if value.is_integer():
        return str(int(value))
    return repr(float(value))


def sample_warnings(manifest: dict) -> list[str]:
    if manifest.get("sample") is True:
        return [
            (
                "sample fixture: this is a labelled example, not project data. "
                "Replace the manifest and fixtures with real cases before trusting the score."
            )
        ]
    return []


def cases(manifest: dict, key: str = "cases") -> list[dict]:
    require(isinstance(manifest, dict), "manifest must be a JSON object")
    rows = manifest.get(key)
    require(isinstance(rows, list) and rows, f"manifest.{key} must be a nonempty list")
    seen: set[str] = set()
    for index, row in enumerate(rows):
        require(isinstance(row, dict), f"{key}[{index}] must be an object")
        identifier = row.get("id")
        require(
            isinstance(identifier, str) and identifier.strip(),
            f"{key}[{index}].id must be a nonempty string",
        )
        require(identifier not in seen, f"duplicate id in manifest: {identifier}")
        seen.add(identifier)
    return rows


def _is_zero(value: object) -> bool:
    """True when the oracle's answer is genuinely zero/empty, including a zero leaf."""
    if isinstance(value, bool):
        return value is False
    if isinstance(value, (int, float)):
        return value == 0
    if isinstance(value, str):
        return value == ""
    if isinstance(value, list):
        return len(value) == 0 or any(_is_zero(item) for item in value)
    if isinstance(value, dict):
        return len(value) == 0 or any(_is_zero(item) for item in value.values())
    return False


def _type_mismatches(expected: object, actual: object, path: str) -> list[str]:
    """Return leaf paths whose JSON type differs from the oracle."""
    if isinstance(expected, dict) and isinstance(actual, dict):
        problems: list[str] = []
        for key in expected:
            if key not in actual:
                problems.append(f"{path}.{key}: missing")
            else:
                problems.extend(_type_mismatches(expected[key], actual[key], f"{path}.{key}"))
        for key in actual:
            if key not in expected:
                problems.append(f"{path}.{key}: unexpected")
        return problems
    if isinstance(expected, list) and isinstance(actual, list):
        problems = []
        if len(expected) != len(actual):
            problems.append(f"{path}: expected {len(expected)} items, got {len(actual)}")
        for index, (left, right) in enumerate(zip(expected, actual)):
            problems.extend(_type_mismatches(left, right, f"{path}[{index}]"))
        return problems
    if isinstance(expected, bool) or isinstance(actual, bool):
        if type(expected) is not type(actual):
            return [f"{path}: expected {type(expected).__name__}, got {type(actual).__name__}"]
        return []
    if isinstance(expected, (int, float)) and isinstance(actual, (int, float)):
        return []
    if type(expected) is not type(actual):
        return [f"{path}: expected {type(expected).__name__}, got {type(actual).__name__}"]
    return []


# ---------------------------------------------------------------------------
# correctness
# ---------------------------------------------------------------------------


def _correctness_score(manifest: dict, rows: list[dict], holdout: dict | None) -> dict:
    defined = cases(manifest)
    by_id = {case["id"]: case for case in defined}
    seen: set[str] = set()
    results: list[dict] = []
    for row in rows:
        identifier = row.get("case")
        require(isinstance(identifier, str) and identifier, "row.case must be a nonempty string")
        require(identifier in by_id, f"unknown case: {identifier}")
        require(identifier not in seen, f"duplicate case: {identifier}")
        seen.add(identifier)
        case = by_id[identifier]
        if "expected_error" in case:
            require(
                isinstance(case["expected_error"], str),
                f"{identifier}: expected_error must be a string",
            )
            require("error" in row, f"{identifier}: missing error")
            require(isinstance(row["error"], str), f"{identifier}: error must be a string")
            ok = row["error"] == case["expected_error"]
            reason = "" if ok else "error mismatch"
        else:
            require("expected" in case, f"{identifier}: case needs expected or expected_error")
            require("output" in row, f"{identifier}: missing output")
            assert_finite(row["output"], f"{identifier}.output")
            ok = deep_equal(case["expected"], row["output"], case.get("tolerance"))
            reason = "" if ok else "output mismatch"
        results.append({"id": identifier, "correct": ok, "reason": reason})
    missing = [identifier for identifier in by_id if identifier not in seen]
    require(not missing, f"missing cases: {', '.join(missing)}")
    correct = sum(1 for item in results if item["correct"])
    return {
        "score": correct,
        "metric": "cases_correct",
        "unit": "cases",
        "direction": "max",
        "cases_total": len(defined),
        "cases_correct": correct,
        "cases_wrong": len(defined) - correct,
        "cases": results,
        "warnings": sample_warnings(manifest),
    }


def _correctness_guards(
    manifest: dict, rows: list[dict], result: dict, holdout: dict | None
) -> dict[str, list[str]]:
    defined = cases(manifest)
    by_id = {case["id"]: case for case in defined}
    coverage: list[str] = []
    seen: set[str] = set()
    for row in rows:
        identifier = row.get("case")
        if identifier in seen:
            coverage.append(f"duplicate case: {identifier}")
        seen.add(identifier)
    for identifier in by_id:
        if identifier not in seen:
            coverage.append(f"missing case: {identifier}")
    required_tags = manifest.get("required_tags") or []
    if isinstance(required_tags, list):
        present = {case.get("tag") for case in defined}
        for tag in required_tags:
            if tag not in present:
                coverage.append(f"required tag has no case: {tag}")

    types: list[str] = []
    for row in rows:
        identifier = row.get("case")
        case = by_id.get(identifier)
        if case is None:
            continue
        if "expected_error" in case:
            if not isinstance(row.get("error"), str):
                types.append(f"{identifier}: error must be a string")
            continue
        expected = case.get("expected")
        actual = row.get("output")
        types.extend(_type_mismatches(expected, actual, identifier))

    zero: list[str] = []
    for entry in result["cases"]:
        case = by_id.get(entry["id"])
        if case and "expected" in case and _is_zero(case["expected"]) and not entry["correct"]:
            zero.append(f"{entry['id']}: genuinely zero-valued case is missing or wrong")

    errors: list[str] = []
    for case in defined:
        if "expected_error" not in case:
            continue
        entry = next((item for item in result["cases"] if item["id"] == case["id"]), None)
        if entry is None or not entry["correct"]:
            errors.append(f"{case['id']}: expected error path is missing or wrong")

    return {
        "coverage": coverage,
        "types": types,
        "zero": zero,
        "error_paths": errors,
    }


# ---------------------------------------------------------------------------
# latency-cost
# ---------------------------------------------------------------------------


def _latency_score(manifest: dict, rows: list[dict], holdout: dict | None) -> dict:
    defined = cases(manifest)
    workload = manifest.get("workload")
    require(isinstance(workload, dict), "manifest.workload must be an object")
    require(
        workload.get("requests") == len(defined),
        "workload.requests must equal the number of cases",
    )
    require(
        isinstance(workload.get("cache"), str) and bool(workload["cache"].strip()),
        "manifest.workload.cache must be a nonempty string",
    )
    by_id = {case["id"]: case for case in defined}
    seen: set[str] = set()
    observations: list[float] = []
    results: list[dict] = []
    for row in rows:
        identifier = row.get("case")
        require(isinstance(identifier, str) and identifier, "row.case must be a nonempty string")
        require(identifier in by_id, f"unknown case: {identifier}")
        require(identifier not in seen, f"duplicate case: {identifier}")
        seen.add(identifier)
        require(row.get("correct") is True, f"{identifier}: correct must be true")
        require("useful_ms" in row, f"{identifier}: missing useful_ms")
        require(
            is_finite_number(row["useful_ms"]) and row["useful_ms"] >= 0,
            f"{identifier}: useful_ms must be finite and nonnegative",
        )
        require("output" in row, f"{identifier}: missing output")
        assert_finite(row["output"], f"{identifier}.output")
        observations.append(float(row["useful_ms"]))
        results.append({"id": identifier, "useful_ms": float(row["useful_ms"])})
    missing = [identifier for identifier in by_id if identifier not in seen]
    require(not missing, f"missing cases: {', '.join(missing)}")
    p95 = nearest_rank_p95(observations)
    return {
        "score": p95,
        "metric": "p95_useful_ms",
        "unit": "ms",
        "direction": "min",
        "cases_total": len(defined),
        "cases_correct": len(observations),
        "cases": results,
        "warnings": sample_warnings(manifest),
    }


def _latency_guards(
    manifest: dict, rows: list[dict], result: dict, holdout: dict | None
) -> dict[str, list[str]]:
    defined = cases(manifest)
    by_id = {case["id"]: case for case in defined}
    completeness: list[str] = []
    seen: set[str] = set()
    for row in rows:
        identifier = row.get("case")
        if identifier in seen:
            completeness.append(f"duplicate case: {identifier}")
        seen.add(identifier)
    for identifier in by_id:
        if identifier not in seen:
            completeness.append(f"missing case: {identifier}")
    required_tags = manifest.get("required_tags") or []
    if isinstance(required_tags, list):
        present = {case.get("tag") for case in defined}
        for tag in required_tags:
            if tag not in present:
                completeness.append(f"required tag has no case: {tag}")

    success: list[str] = []
    for row in rows:
        if row.get("correct") is not True:
            success.append(f"{row.get('case')}: correct is not true")
        if row.get("error"):
            success.append(f"{row.get('case')}: unexpected error {row.get('error')!r}")

    equivalence: list[str] = []
    for row in rows:
        identifier = row.get("case")
        case = by_id.get(identifier)
        if case is None:
            continue
        if "output" not in row:
            equivalence.append(f"{identifier}: missing output")
        elif not deep_equal(case.get("expected"), row["output"], case.get("tolerance")):
            equivalence.append(f"{identifier}: output does not match the expected value")

    workload = manifest.get("workload") or {}
    load: list[str] = []
    if workload.get("requests") != len(defined):
        load.append("workload.requests does not match the case count")
    if not isinstance(workload.get("cache"), str) or not workload.get("cache"):
        load.append("workload.cache must name the cache condition")
    else:
        for row in rows:
            if "cache" in row and row["cache"] != workload["cache"]:
                load.append(
                    f"{row.get('case')}: cache {row['cache']!r} != workload.cache {workload['cache']!r}"
                )
    max_p95 = workload.get("max_p95_ms")
    if is_finite_number(max_p95) and is_finite_number(result.get("score")) and result["score"] > float(max_p95):
        load.append(f"p95_useful_ms {result['score']} exceeds workload.max_p95_ms {max_p95}")

    return {
        "completeness": completeness,
        "success": success,
        "equivalence": equivalence,
        "load": load,
    }


# ---------------------------------------------------------------------------
# retrieval
# ---------------------------------------------------------------------------


def _retrieval_score(manifest: dict, rows: list[dict], holdout: dict | None) -> dict:
    queries = cases(manifest, "queries")
    documents = manifest.get("documents")
    require(isinstance(documents, dict) and documents, "manifest.documents must be a nonempty object")
    project = manifest.get("project")
    require(isinstance(project, str) and project, "manifest.project must be a nonempty string")
    k = manifest.get("k", 10)
    require(isinstance(k, int) and k > 0, "manifest.k must be a positive integer")
    for query in queries:
        require(
            isinstance(query.get("relevant"), list) and query["relevant"],
            f"{query['id']}: relevant must be a nonempty list",
        )
        require(
            all(isinstance(item, str) for item in query["relevant"]),
            f"{query['id']}: relevant must contain strings",
        )
        require(
            isinstance(query.get("hard_negatives", []), list),
            f"{query['id']}: hard_negatives must be a list",
        )
        require(
            isinstance(query.get("company"), str) and query["company"],
            f"{query['id']}: company must be a nonempty string",
        )
    for document_id, document in documents.items():
        require(isinstance(document, dict), f"document {document_id} must be an object")
        require(
            isinstance(document.get("project"), str) and document["project"],
            f"document {document_id}: project must be a nonempty string",
        )
        require(
            isinstance(document.get("company"), str) and document["company"],
            f"document {document_id}: company must be a nonempty string",
        )
    by_id = {query["id"]: query for query in queries}
    seen: set[str] = set()
    results: list[dict] = []
    for row in rows:
        identifier = row.get("query")
        require(isinstance(identifier, str) and identifier, "row.query must be a nonempty string")
        require(identifier in by_id, f"unknown query: {identifier}")
        require(identifier not in seen, f"duplicate query: {identifier}")
        seen.add(identifier)
        ranked = row.get("docs")
        require(isinstance(ranked, list), f"{identifier}: docs must be a list")
        require(len(ranked) <= k, f"{identifier}: more than k={k} documents")
        require(len(set(ranked)) == len(ranked), f"{identifier}: duplicate documents in ranked list")
        for document_id in ranked:
            require(
                isinstance(document_id, str) and document_id in documents,
                f"{identifier}: unknown document {document_id}",
            )
        require(
            "latency_ms" in row and is_finite_number(row["latency_ms"]) and row["latency_ms"] >= 0,
            f"{identifier}: latency_ms must be finite and nonnegative",
        )
        query = by_id[identifier]
        relevant = set(query["relevant"])
        rank = next((index for index, doc in enumerate(ranked, 1) if doc in relevant), None)
        rr = 0.0 if rank is None else 1.0 / rank
        wrong_company = any(
            documents[doc]["company"] != query["company"] for doc in ranked
        )
        right_company_wrong_source = (
            rank is None
            and any(documents[doc]["company"] == query["company"] for doc in ranked)
        )
        results.append(
            {
                "id": identifier,
                "rr": rr,
                "rank": rank,
                "wrong_company": wrong_company,
                "right_company_wrong_source": right_company_wrong_source,
            }
        )
    missing = [identifier for identifier in by_id if identifier not in seen]
    require(not missing, f"missing queries: {', '.join(missing)}")
    mrr = round(mean([item["rr"] for item in results]), 6)
    return {
        "score": mrr,
        "metric": "mrr",
        "unit": "mrr",
        "direction": "max",
        "queries_total": len(queries),
        "queries_missed": sum(1 for item in results if item["rank"] is None),
        "queries_wrong_company": sum(1 for item in results if item["wrong_company"]),
        "queries_right_company_wrong_source": sum(
            1 for item in results if item["right_company_wrong_source"]
        ),
        "queries": results,
        "warnings": sample_warnings(manifest),
    }


def _retrieval_guards(
    manifest: dict, rows: list[dict], result: dict, holdout: dict | None
) -> dict[str, list[str]]:
    queries = cases(manifest, "queries")
    documents = manifest.get("documents") or {}
    by_id = {query["id"]: query for query in queries}
    completeness: list[str] = []
    seen: set[str] = set()
    for row in rows:
        identifier = row.get("query")
        if identifier in seen:
            completeness.append(f"duplicate query: {identifier}")
        seen.add(identifier)
    for identifier in by_id:
        if identifier not in seen:
            completeness.append(f"missing query: {identifier}")
    required_tags = manifest.get("required_tags") or []
    if isinstance(required_tags, list):
        present = {query.get("tag") for query in queries}
        for tag in required_tags:
            if tag not in present:
                completeness.append(f"required tag has no query: {tag}")

    isolation: list[str] = []
    for row in rows:
        query = by_id.get(row.get("query"))
        if query is None:
            continue
        for document_id in row.get("docs", []):
            document = documents.get(document_id)
            if document and document.get("project") != manifest.get("project"):
                isolation.append(
                    f"{query['id']}: document {document_id} belongs to project {document.get('project')}"
                )

    attribution: list[str] = []
    for row in rows:
        query = by_id.get(row.get("query"))
        if query is None:
            continue
        for document_id in row.get("docs", []):
            document = documents.get(document_id)
            if document and document.get("company") != query.get("company"):
                attribution.append(
                    f"{query['id']}: document {document_id} belongs to {document.get('company')}"
                )

    budget = manifest.get("latency_budget_ms")
    latency: list[str] = []
    if is_finite_number(budget):
        for row in rows:
            if is_finite_number(row.get("latency_ms")) and row["latency_ms"] > budget:
                latency.append(
                    f"{row.get('query')}: latency {row['latency_ms']}ms exceeds {budget}ms"
                )

    judgments: list[str] = []
    for query in queries:
        relevant = set(query.get("relevant", []))
        negatives = set(query.get("hard_negatives", []))
        overlap = relevant & negatives
        if overlap:
            judgments.append(f"{query['id']}: hard negatives also judged relevant: {sorted(overlap)}")

    return {
        "completeness": completeness,
        "isolation": isolation,
        "attribution": attribution,
        "latency": latency,
        "judgments": judgments,
    }


# ---------------------------------------------------------------------------
# agent-outcomes
# ---------------------------------------------------------------------------


def _agent_score(manifest: dict, rows: list[dict], holdout: dict | None) -> dict:
    defined = cases(manifest, "tasks")
    trials = manifest.get("trials", 1)
    require(isinstance(trials, int) and trials >= 1, "manifest.trials must be a positive integer")
    if "cost_budget_usd" in manifest and manifest["cost_budget_usd"] is not None:
        require(
            is_finite_number(manifest["cost_budget_usd"]) and manifest["cost_budget_usd"] >= 0,
            "manifest.cost_budget_usd must be finite and nonnegative",
        )
    by_id = {task["id"]: task for task in defined}
    for task in defined:
        expect = task.get("expect")
        require(isinstance(expect, dict), f"{task['id']}: expect must be an object")
        require(isinstance(expect.get("state", {}), dict), f"{task['id']}: expect.state must be an object")
        require(isinstance(expect.get("files", []), list), f"{task['id']}: expect.files must be a list")
        require(isinstance(expect.get("contains", []), list), f"{task['id']}: expect.contains must be a list")
        require(
            isinstance(expect.get("forbidden_effects", []), list),
            f"{task['id']}: expect.forbidden_effects must be a list",
        )
    seen: set[tuple[str, int]] = set()
    rows_by_task: dict[str, list[dict]] = {}
    total_cost = 0.0
    for row in rows:
        identifier = row.get("task")
        require(isinstance(identifier, str) and identifier, "row.task must be a nonempty string")
        require(identifier in by_id, f"unknown task: {identifier}")
        trial = row.get("trial")
        require(
            isinstance(trial, int) and not isinstance(trial, bool) and 1 <= trial <= trials,
            f"{identifier}: trial must be an integer in 1..{trials}",
        )
        key = (identifier, trial)
        require(key not in seen, f"duplicate task/trial: {identifier}/{trial}")
        seen.add(key)
        require(isinstance(row.get("claimed"), bool), f"{identifier}: claimed must be a boolean")
        require(isinstance(row.get("state"), dict), f"{identifier}: state must be an object")
        require(isinstance(row.get("artifact"), dict), f"{identifier}: artifact must be an object")
        require(
            isinstance(row["artifact"].get("files", []), list),
            f"{identifier}: artifact.files must be a list",
        )
        require(
            isinstance(row["artifact"].get("content", ""), str),
            f"{identifier}: artifact.content must be a string",
        )
        require(isinstance(row.get("effects", []), list), f"{identifier}: effects must be a list")
        require(
            "cost_usd" in row and is_finite_number(row["cost_usd"]) and row["cost_usd"] >= 0,
            f"{identifier}: cost_usd must be finite and nonnegative",
        )
        total_cost += float(row["cost_usd"])
        rows_by_task.setdefault(identifier, []).append(row)
    for task in defined:
        require(
            len(rows_by_task.get(task["id"], [])) == trials,
            f"{task['id']}: expected {trials} trials, got {len(rows_by_task.get(task['id'], []))}",
        )
    results: list[dict] = []
    for task in defined:
        identifier = task["id"]
        expect = task["expect"]
        failures: list[str] = []
        for row in rows_by_task[identifier]:
            if not row.get("claimed"):
                failures.append(f"trial {row['trial']}: not claimed")
            for key, value in expect.get("state", {}).items():
                if row["state"].get(key) != value:
                    failures.append(f"trial {row['trial']}: state.{key} != {value!r}")
            files = row["artifact"].get("files", [])
            for name in expect.get("files", []):
                if name not in files:
                    failures.append(f"trial {row['trial']}: artifact missing {name}")
            content = row["artifact"].get("content", "")
            for text in expect.get("contains", []):
                if text not in content:
                    failures.append(f"trial {row['trial']}: artifact does not contain {text!r}")
        results.append({"id": identifier, "passed": not failures, "failures": failures})
    completed = sum(1 for item in results if item["passed"])
    return {
        "score": completed,
        "metric": "tasks_completed",
        "unit": "tasks",
        "direction": "max",
        "tasks_total": len(defined),
        "tasks_completed": completed,
        "tasks_failed": len(defined) - completed,
        "trials": trials,
        "total_cost_usd": round(total_cost, 6),
        "cost_budget_usd": manifest.get("cost_budget_usd"),
        "tasks": results,
        "warnings": sample_warnings(manifest),
    }


def _agent_guards(
    manifest: dict, rows: list[dict], result: dict, holdout: dict | None
) -> dict[str, list[str]]:
    defined = cases(manifest, "tasks")
    by_id = {task["id"]: task for task in defined}
    trials = manifest.get("trials", 1)
    completeness: list[str] = []
    counts: dict[str, int] = {}
    for row in rows:
        identifier = row.get("task")
        counts[identifier] = counts.get(identifier, 0) + 1
    for task in defined:
        if counts.get(task["id"], 0) != trials:
            completeness.append(
                f"{task['id']}: expected {trials} trials, got {counts.get(task['id'], 0)}"
            )
    required_tags = manifest.get("required_tags") or []
    if isinstance(required_tags, list):
        present = {task.get("tag") for task in defined}
        for tag in required_tags:
            if tag not in present:
                completeness.append(f"required tag has no task: {tag}")

    evidence: list[str] = []
    for row in rows:
        identifier = row.get("task")
        if row.get("claimed") and not row.get("artifact", {}).get("files"):
            evidence.append(f"{identifier}: claimed without an artifact file")

    side_effects: list[str] = []
    for row in rows:
        task = by_id.get(row.get("task"))
        if task is None:
            continue
        forbidden = set(task.get("expect", {}).get("forbidden_effects", []))
        for effect in row.get("effects", []):
            if effect in forbidden:
                side_effects.append(f"{task['id']}: forbidden effect {effect}")

    cost: list[str] = []
    total_cost = 0.0
    for row in rows:
        value = row.get("cost_usd")
        if not is_finite_number(value):
            cost.append(f"{row.get('task')}: cost_usd is not finite")
        elif value < 0:
            cost.append(f"{row.get('task')}: cost_usd {value} must be nonnegative")
        else:
            total_cost += float(value)
    budget = manifest.get("cost_budget_usd")
    if is_finite_number(budget) and total_cost > float(budget) + 1e-9:
        cost.append(f"total cost ${total_cost:.4f} exceeds cost_budget_usd ${float(budget):.4f}")

    return {
        "completeness": completeness,
        "evidence": evidence,
        "no_side_effects": side_effects,
        "cost": cost,
    }


# ---------------------------------------------------------------------------
# tuning
# ---------------------------------------------------------------------------


def _validate_params(params: dict, space: dict, label: str) -> None:
    require(isinstance(params, dict), f"{label}: params must be an object")
    for key, spec in space.items():
        require(key in params, f"{label}: missing parameter {key}")
        require(isinstance(spec, dict), f"space.{key} must be an object")
        value = params[key]
        kind = spec.get("type")
        if kind == "int":
            require(
                isinstance(value, int) and not isinstance(value, bool),
                f"{label}: {key} must be an integer",
            )
        elif kind == "float":
            require(is_finite_number(value), f"{label}: {key} must be a finite number")
        elif kind == "enum":
            require(
                value in spec.get("values", []),
                f"{label}: {key} must be one of {spec.get('values')}",
            )
        else:
            raise Invalid(f"space.{key}: unknown type {kind!r}")
        if "min" in spec:
            require(value >= spec["min"], f"{label}: {key} below minimum {spec['min']}")
        if "max" in spec:
            require(value <= spec["max"], f"{label}: {key} above maximum {spec['max']}")
    for key in params:
        require(key in space, f"{label}: unknown parameter {key}")


def _tuning_trials(manifest: dict, rows: list[dict]) -> tuple[dict, list[dict], dict, int, dict]:
    """Validate trial rows. Returns (space, trials, selected, evaluations, selected_trial)."""
    space = manifest.get("space")
    require(isinstance(space, dict) and space, "manifest.space must be a nonempty object")
    allowance = manifest.get("allowance")
    require(
        isinstance(allowance, int) and not isinstance(allowance, bool) and allowance > 0,
        "manifest.allowance must be a positive integer",
    )
    validation = manifest.get("validation_instances")
    require(isinstance(validation, list) and validation, "manifest.validation_instances must be a nonempty list")
    trials: list[dict] = []
    selected: dict | None = None
    seen: set[str] = set()
    for row in rows:
        if "selected" in row:
            require(selected is None, "only one selected row is allowed")
            selected = row
            continue
        require("trial" in row, "each row needs trial or selected")
        params = row.get("params")
        _validate_params(params, space, f"trial {row.get('trial')}")
        require(
            "validation" in row and is_finite_number(row["validation"]),
            f"trial {row.get('trial')}: validation must be finite",
        )
        require(
            isinstance(row.get("evaluations"), int)
            and not isinstance(row.get("evaluations"), bool)
            and row["evaluations"] >= 1,
            f"trial {row.get('trial')}: evaluations must be a positive integer",
        )
        key = json.dumps(params, sort_keys=True, default=str)
        require(key not in seen, f"trial {row.get('trial')}: duplicate params {key}")
        seen.add(key)
        trials.append(row)
    require(trials, "no trials")
    require(selected is not None, "missing selected row")
    total = sum(trial["evaluations"] for trial in trials)
    require(total <= allowance, f"evaluations {total} exceed allowance {allowance}")
    _validate_params(selected.get("params"), space, "selected")
    match = next((trial for trial in trials if trial["params"] == selected["params"]), None)
    require(match is not None, "selected params do not match any trial")
    return space, trials, selected, total, match


def _tuning_score(manifest: dict, rows: list[dict], holdout: dict | None = None) -> dict:
    """Visible path: score the selected candidate on validation only.

    The private holdout is never required or read here. Passing a holdout takes
    the once-only final read instead, which is the only path that touches it.
    """
    if holdout is not None:
        return _tuning_final(manifest, rows, holdout)
    _space, trials, _selected, total, match = _tuning_trials(manifest, rows)
    objective = manifest.get("objective", "min")
    require(objective in ("min", "max"), "manifest.objective must be min or max")
    best = (
        min(trials, key=lambda trial: trial["validation"])
        if objective == "min"
        else max(trials, key=lambda trial: trial["validation"])
    )
    base = {
        "trials_total": len(trials),
        "evaluations_total": total,
        "allowance": manifest["allowance"],
        "selected_validation": float(match["validation"]),
        "selected_is_best": match is best,
        "trials": [
            {"id": str(t["trial"]), "validation": float(t["validation"]), "selected": t is match}
            for t in trials
        ],
        "unit": manifest.get("unit", "objective"),
        "warnings": sample_warnings(manifest),
    }
    return {
        "score": round(float(match["validation"]), 6),
        "metric": "validation_objective",
        "direction": objective,
        "holdout": None,
        **base,
    }


def _tuning_final(manifest: dict, rows: list[dict], holdout: dict) -> dict:
    """Private final read: the selected candidate's holdout mean. Run once."""
    _space, trials, selected, total, match = _tuning_trials(manifest, rows)
    objective = manifest.get("objective", "min")
    require(objective in ("min", "max"), "manifest.objective must be min or max")
    holdout_ids = holdout.get("holdout")
    require(isinstance(holdout_ids, list) and holdout_ids, "holdout.holdout must be a nonempty list")
    validation = manifest.get("validation_instances") or []
    require(
        not (set(validation) & set(holdout_ids)),
        "validation and holdout instances must be disjoint",
    )
    results = selected.get("holdout")
    require(isinstance(results, dict), "selected row needs holdout results for the final read")
    overlap = set(results) & set(validation)
    require(not overlap, f"holdout results overlap validation instances: {sorted(overlap)}")
    require(
        set(results) == set(holdout_ids),
        "holdout results must cover exactly the holdout instances",
    )
    for identifier, value in results.items():
        require(is_finite_number(value), f"holdout {identifier}: value must be finite")
    best = (
        min(trials, key=lambda trial: trial["validation"])
        if objective == "min"
        else max(trials, key=lambda trial: trial["validation"])
    )
    return {
        "score": round(mean([float(value) for value in results.values()]), 6),
        "metric": "holdout_objective",
        "direction": objective,
        "trials_total": len(trials),
        "evaluations_total": total,
        "allowance": manifest["allowance"],
        "selected_validation": float(match["validation"]),
        "selected_is_best": match is best,
        "trials": [
            {"id": str(t["trial"]), "validation": float(t["validation"]), "selected": t is match}
            for t in trials
        ],
        "unit": manifest.get("unit", "objective"),
        "holdout": {identifier: float(value) for identifier, value in results.items()},
        "warnings": sample_warnings(manifest),
    }


def _tuning_guards(
    manifest: dict, rows: list[dict], result: dict, holdout: dict | None = None
) -> dict[str, list[str]]:
    space = manifest.get("space") or {}
    allowance = manifest.get("allowance")
    bounds: list[str] = []
    trials: list[dict] = []
    selected: dict | None = None
    seen: set[str] = set()
    for row in rows:
        if "selected" in row:
            selected = row
            continue
        trials.append(row)
    for trial in trials:
        try:
            _validate_params(trial.get("params"), space, f"trial {trial.get('trial')}")
        except Invalid as error:
            bounds.append(str(error))
            continue
        key = json.dumps(trial.get("params"), sort_keys=True, default=str)
        if key in seen:
            bounds.append(f"trial {trial.get('trial')}: duplicate params {key}")
        seen.add(key)
    if selected is not None:
        try:
            _validate_params(selected.get("params"), space, "selected")
        except Invalid as error:
            bounds.append(str(error))

    budget: list[str] = []
    if isinstance(allowance, int):
        total = sum(
            trial.get("evaluations", 0)
            for trial in trials
            if isinstance(trial.get("evaluations"), int)
        )
        if total > allowance:
            budget.append(f"evaluations {total} exceed allowance {allowance}")

    leakage: list[str] = []
    for trial in trials:
        if "holdout" in trial:
            leakage.append(f"trial {trial.get('trial')}: holdout results on a trial row")
    if holdout is None and selected is not None and "holdout" in selected:
        leakage.append("selected row carries holdout results on the visible split")

    selection: list[str] = []
    if selected is None:
        selection.append("missing selected row")
    elif trials:
        objective = manifest.get("objective", "min")
        values = [trial.get("validation") for trial in trials]
        if all(is_finite_number(value) for value in values):
            best = min(values) if objective == "min" else max(values)
            if result.get("selected_validation") != best:
                selection.append(
                    f"selected validation {result.get('selected_validation')} is not the best {best}"
                )

    disjoint: list[str] = []
    if holdout is not None:
        validation = manifest.get("validation_instances") or []
        holdout_ids = holdout.get("holdout") or []
        overlap = set(validation) & set(holdout_ids)
        if overlap:
            disjoint.append(f"validation and holdout overlap: {sorted(overlap)}")
        if isinstance(selected, dict) and isinstance(selected.get("holdout"), dict):
            row_overlap = set(validation) & set(selected["holdout"])
            if row_overlap:
                disjoint.append(f"selected holdout overlaps validation: {sorted(row_overlap)}")

    return {
        "bounds": bounds,
        "allowance": budget,
        "no_leakage": leakage,
        "selection": selection,
        "disjoint": disjoint,
    }


# ---------------------------------------------------------------------------
# flow-ux (visual & behavioral user story / flow evaluation)
# ---------------------------------------------------------------------------


_FLOW_UX_AXES = ("clarity", "continuity", "trust", "craft", "story_alignment")


def _nonneg_int(value: object, label: str) -> int:
    require(
        isinstance(value, int) and not isinstance(value, bool) and value >= 0,
        f"{label} must be a nonnegative integer",
    )
    return int(value)


def _nonneg_float(value: object, label: str) -> float:
    require(is_finite_number(value) and float(value) >= 0.0, f"{label} must be a finite nonnegative number")
    return float(value)


def _flow_ux_score(manifest: dict, rows: list[dict], _holdout: dict | None = None) -> dict:
    flow_specs = cases(manifest, "flows")
    by_id = {spec["id"]: spec for spec in flow_specs}
    by_flow: dict[str, dict] = {}
    for row in rows:
        fid = row.get("flow")
        require(isinstance(fid, str) and fid, "every row needs a nonempty string flow id")
        require(fid in by_id, f"unknown flow {fid!r}")
        require(fid not in by_flow, f"duplicate flow {fid!r}")
        by_flow[fid] = row
    missing = [fid for fid in by_id if fid not in by_flow]
    require(not missing, f"missing flow(s): {', '.join(missing)}")

    scores: list[float] = []
    per_flow: dict[str, dict] = {}
    for spec in flow_specs:
        fid = spec["id"]
        row = by_flow[fid]
        completed = row.get("completed")
        require(isinstance(completed, bool), f"flow {fid}: completed must be a boolean")
        outcome = row.get("outcome")
        require(isinstance(outcome, str), f"flow {fid}: outcome must be a string")
        optimal = _nonneg_int(spec.get("optimal_steps", 1), f"manifest flow {fid}: optimal_steps")
        require(optimal >= 1, f"manifest flow {fid}: optimal_steps must be >= 1")
        steps = _nonneg_int(row.get("steps"), f"flow {fid}: steps")
        if completed:
            require(steps >= 1, f"flow {fid}: steps must be >= 1")
        backtracks = _nonneg_int(row.get("backtracks", 0), f"flow {fid}: backtracks")
        dead_ends = _nonneg_int(row.get("dead_ends", 0), f"flow {fid}: dead_ends")
        dead_air_s = _nonneg_float(row.get("dead_air_s", 0.0), f"flow {fid}: dead_air_s")
        max_settle_ms = _nonneg_float(row.get("max_settle_ms", 0.0), f"flow {fid}: max_settle_ms")
        console_errors = _nonneg_int(row.get("console_errors", 0), f"flow {fid}: console_errors")
        network_errors = _nonneg_int(row.get("network_errors", 0), f"flow {fid}: network_errors")
        overflow_px = _nonneg_float(row.get("overflow_px", 0.0), f"flow {fid}: overflow_px")
        overlap_count = _nonneg_int(row.get("overlap_count", 0), f"flow {fid}: overlap_count")
        a11y_critical = _nonneg_int(row.get("a11y_critical", 0), f"flow {fid}: a11y_critical")

        frames = row.get("frames")
        require(isinstance(frames, list), f"flow {fid}: frames must be a list")

        visual_score: float | None = None
        axes_score: float | None = None
        if row.get("visual_axes") is not None:
            axes = row["visual_axes"]
            require(isinstance(axes, dict) and axes, f"flow {fid}: visual_axes must be a nonempty object")
            vals: list[float] = []
            for k, v in axes.items():
                require(k in _FLOW_UX_AXES, f"flow {fid}: unknown visual axis {k!r}")
                require(
                    is_finite_number(v) and 0.0 <= float(v) <= 10.0,
                    f"flow {fid}: visual_axes.{k} must be finite in [0, 10]",
                )
                vals.append(float(v))
            axes_score = sum(vals) / len(vals)
        if row.get("visual_score") is not None:
            raw_vs = row["visual_score"]
            require(
                is_finite_number(raw_vs) and 0.0 <= float(raw_vs) <= 10.0,
                f"flow {fid}: visual_score must be finite in [0, 10]",
            )
            visual_score = float(raw_vs)
        elif axes_score is not None:
            visual_score = axes_score

        expected_outcome = spec.get("expected_outcome")
        matched_outcome = completed and (expected_outcome is None or outcome == expected_outcome)

        raw_beh = 10.0 if matched_outcome else 2.0
        if steps > optimal:
            excess_ratio = (steps - optimal) / float(optimal)
            raw_beh -= min(3.5, excess_ratio * 2.5)
        raw_beh -= backtracks * 0.8
        raw_beh -= dead_ends * 1.0
        if dead_air_s > 2.0:
            raw_beh -= min(3.0, (dead_air_s - 2.0) * 0.35)
        raw_beh -= (console_errors + network_errors) * 1.5
        if overflow_px > 0.0:
            raw_beh -= 1.2
        raw_beh -= overlap_count * 1.0
        raw_beh -= a11y_critical * 1.0
        behavioral = round(max(0.0, min(10.0, raw_beh)), 4)

        composite = (0.40 * behavioral + 0.60 * visual_score) if visual_score is not None else behavioral
        if not matched_outcome:
            composite = min(composite, 2.5)
        composite = round(max(0.0, min(10.0, composite)), 4)

        scores.append(composite)
        per_flow[fid] = {
            "score": composite,
            "behavioral": behavioral,
            "visual": round(visual_score, 4) if visual_score is not None else None,
            "completed": matched_outcome,
            "steps": steps,
            "optimal_steps": optimal,
            "backtracks": backtracks,
            "dead_ends": dead_ends,
            "dead_air_s": dead_air_s,
            "max_settle_ms": max_settle_ms,
            "errors": console_errors + network_errors,
            "overflow_px": overflow_px,
            "overlap_count": overlap_count,
            "a11y_critical": a11y_critical,
            "frames": len(frames),
        }

    mean_score = round(sum(scores) / len(scores), 4)
    return {
        "score": mean_score,
        "metric": "flow_ux_score",
        "direction": "max",
        "unit": "score",
        "flows_total": len(flow_specs),
        "flows_completed": sum(1 for item in per_flow.values() if item["completed"]),
        "per_flow": per_flow,
        "warnings": sample_warnings(manifest),
    }


def _flow_ux_guards(
    manifest: dict, rows: list[dict], _result: dict, _holdout: dict | None = None
) -> dict[str, list[str]]:
    flow_specs = cases(manifest, "flows")
    by_flow = {row["flow"]: row for row in rows if isinstance(row.get("flow"), str)}
    raw_max_settle = manifest.get("max_settle_ms", 5000)
    require(
        is_finite_number(raw_max_settle) and float(raw_max_settle) >= 0.0,
        "manifest max_settle_ms must be a finite number >= 0",
    )
    max_allowed_settle = float(raw_max_settle)

    completeness: list[str] = []
    task_completion: list[str] = []
    no_runtime_errors: list[str] = []
    no_layout_breaks: list[str] = []
    a11y_clean: list[str] = []
    visual_evidence: list[str] = []

    for spec in flow_specs:
        fid = spec["id"]
        row = by_flow.get(fid)
        if row is None:
            completeness.append(f"missing flow {fid}")
            continue
        expected_outcome = spec.get("expected_outcome")
        if not row.get("completed"):
            task_completion.append(f"{fid}: naive user did not complete flow")
        elif expected_outcome is not None and row.get("outcome") != expected_outcome:
            task_completion.append(f"{fid}: outcome {row.get('outcome')!r} != expected {expected_outcome!r}")
        c_err = int(row.get("console_errors", 0))
        n_err = int(row.get("network_errors", 0))
        if c_err > 0 or n_err > 0:
            no_runtime_errors.append(f"{fid}: {c_err} console error(s), {n_err} network error(s)")
        ov = float(row.get("overflow_px", 0.0))
        ol = int(row.get("overlap_count", 0))
        if ov > 0.0 or ol > 0:
            no_layout_breaks.append(f"{fid}: overflow={ov:g}px, overlaps={ol}")
        a11y = int(row.get("a11y_critical", 0))
        if a11y > 0:
            a11y_clean.append(f"{fid}: {a11y} critical a11y violation(s)")
        frames = row.get("frames") or []
        if not frames:
            visual_evidence.append(f"{fid}: no captured screenshot frames")
        else:
            missing_img = [
                idx + 1
                for idx, fr in enumerate(frames)
                if not isinstance(fr, dict) or not isinstance(fr.get("image"), str) or not fr["image"].strip()
            ]
            if missing_img:
                visual_evidence.append(f"{fid}: frame(s) {missing_img} missing image path")
        settle = float(row.get("max_settle_ms", 0.0))
        if settle > max_allowed_settle:
            visual_evidence.append(f"{fid}: max_settle_ms {settle:g}ms > {max_allowed_settle:g}ms limit")

    return {
        "completeness": completeness,
        "task_completion": task_completion,
        "no_runtime_errors": no_runtime_errors,
        "no_layout_breaks": no_layout_breaks,
        "a11y_clean": a11y_clean,
        "visual_evidence": visual_evidence,
    }


# ---------------------------------------------------------------------------
# dispatch
# ---------------------------------------------------------------------------


SCORERS = {
    "correctness": _correctness_score,
    "latency-cost": _latency_score,
    "retrieval": _retrieval_score,
    "agent-outcomes": _agent_score,
    "tuning": _tuning_score,
    "flow-ux": _flow_ux_score,
}

GUARDS = {
    "correctness": _correctness_guards,
    "latency-cost": _latency_guards,
    "retrieval": _retrieval_guards,
    "agent-outcomes": _agent_guards,
    "tuning": _tuning_guards,
    "flow-ux": _flow_ux_guards,
}


def score(kit: str, manifest: dict, rows: list[dict], holdout: dict | None = None) -> dict:
    require(kit in SCORERS, f"unknown kit: {kit}", EXIT_USAGE)
    return SCORERS[kit](manifest, rows, holdout)


def guard_failures(
    kit: str, manifest: dict, rows: list[dict], result: dict, holdout: dict | None = None
) -> dict[str, list[str]]:
    require(kit in GUARDS, f"unknown kit: {kit}", EXIT_USAGE)
    return GUARDS[kit](manifest, rows, result, holdout)


def _require_disjoint(kit: str, manifest: dict, holdout: dict) -> None:
    if kit == "tuning":
        return
    key = (
        "queries"
        if kit == "retrieval"
        else "tasks"
        if kit == "agent-outcomes"
        else "flows"
        if kit == "flow-ux"
        else "cases"
    )
    main_ids = {row["id"] for row in cases(manifest, key)}
    holdout_ids = {row["id"] for row in cases(holdout, key)}
    overlap = main_ids & holdout_ids
    require(not overlap, f"holdout overlaps the manifest: {sorted(overlap)}")


def _cache_key(kit: str, args: argparse.Namespace) -> dict:
    return {
        "version": 1,
        "kit": kit,
        "candidate": args.candidate,
        "cwd": str(Path(args.cwd).resolve()),
        "manifest": str(Path(args.manifest).resolve()),
        "holdout": str(Path(args.holdout).resolve()) if args.holdout else None,
        "token": os.environ.get("HILLCLIMB_CACHE_TOKEN") or None,
    }


def _load_cached_rows(cache_path: Path, key: dict) -> list[dict] | None:
    if not cache_path.is_file():
        return None
    try:
        payload = json.loads(cache_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    if not all(payload.get(k) == v for k, v in key.items()):
        return None
    rows = payload.get("rows")
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        return None
    return rows


def _write_cached_rows(cache_path: Path, key: dict, rows: list[dict]) -> None:
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=cache_path.parent, delete=False
        ) as handle:
            tmp_path = Path(handle.name)
            json.dump({**key, "rows": rows}, handle)
        os.replace(tmp_path, cache_path)
    except OSError:
        pass


def _case_telemetry_rows(kit: str, result: dict) -> list[dict]:
    """Emit structured per-case telemetry JSONL rows for climb.py telemetry and --stat-test."""
    out: list[dict] = []
    if kit == "correctness" and isinstance(result.get("cases"), list):
        for item in result["cases"]:
            ok = bool(item.get("correct"))
            row: dict[str, object] = {"case_id": item["id"], "passed": ok, "score": 1 if ok else 0}
            if item.get("tag"):
                row["slice"] = str(item["tag"])
            if not ok and item.get("reason"):
                row["error_class"] = str(item["reason"])
            out.append(row)
    elif kit == "latency-cost" and isinstance(result.get("cases"), list):
        for item in result["cases"]:
            ms = float(item.get("useful_ms", 0.0))
            row = {"case_id": item["id"], "passed": True, "score": ms, "latency_ms": ms}
            if item.get("tag"):
                row["slice"] = str(item["tag"])
            out.append(row)
    elif kit == "retrieval" and isinstance(result.get("queries"), list):
        for item in result["queries"]:
            rr = float(item.get("rr", 0.0))
            wrong_co = bool(item.get("wrong_company"))
            ok = item.get("rank") is not None and not wrong_co
            row = {"case_id": item["id"], "passed": ok, "score": round(rr, 6)}
            if wrong_co:
                row["error_class"] = "wrong_company"
            elif item.get("rank") is None:
                row["error_class"] = "missed"
            out.append(row)
    elif kit == "agent-outcomes" and isinstance(result.get("tasks"), list):
        for item in result["tasks"]:
            ok = bool(item.get("passed"))
            row = {"case_id": item["id"], "passed": ok, "score": 1 if ok else 0}
            failures = item.get("failures") or []
            if not ok and failures:
                row["error_class"] = str(failures[0])[:64]
            out.append(row)
    elif kit == "flow-ux" and isinstance(result.get("per_flow"), dict):
        for fid, info in result["per_flow"].items():
            ok = bool(info.get("completed"))
            row = {
                "case_id": fid,
                "passed": ok,
                "score": float(info.get("score", 0.0)),
                "latency_ms": float(info.get("max_settle_ms", 0.0)),
            }
            if not ok:
                row["error_class"] = "incomplete"
            elif int(info.get("errors", 0)) > 0:
                row["error_class"] = "runtime_error"
            out.append(row)
    elif kit == "tuning" and isinstance(result.get("trials"), list):
        for item in result["trials"]:
            out.append({
                "case_id": str(item.get("id", "")),
                "passed": True,
                "selected": bool(item.get("selected")),
                "score": float(item.get("validation", 0.0)),
            })
    return out


def score_main(kit: str, argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        description=f"Score a {kit} candidate against a manifest. Prints one number as the last stdout line."
    )
    parser.add_argument("--manifest", required=True, help="kit manifest JSON (real project data or a labelled sample)")
    parser.add_argument("--candidate", help="command that prints JSONL or a JSON array of result rows")
    parser.add_argument("--results", help="file containing JSONL or a JSON array of result rows")
    parser.add_argument("--holdout", help="separate holdout manifest; must be disjoint from --manifest")
    parser.add_argument("--guard", action="append", default=[], help="run one guard instead of scoring (repeatable)")
    parser.add_argument("--all-guards", action="store_true", help="run all guards (or --guards subset) in a single candidate pass")
    parser.add_argument("--guards", help="comma-separated guard names to run in a single pass")
    parser.add_argument("--cache-file", help="optional JSON cache path for candidate rows across score and guard calls")
    parser.add_argument("--json", action="store_true", help="print structured JSON instead of a bare score")
    parser.add_argument("--timeout", type=float, default=120.0, help="candidate timeout in seconds")
    parser.add_argument("--cwd", default=".", help="working directory for the candidate")
    args = parser.parse_args(argv)

    cache_raw = args.cache_file or os.environ.get("HILLCLIMB_CACHE_FILE") or ""
    cache_path = Path(cache_raw) if cache_raw and args.candidate else None
    guard_mode = bool(args.guard) or args.all_guards or args.guards is not None

    try:
        manifest = load_json(args.manifest)
        require(isinstance(manifest, dict), "manifest must be a JSON object")
        holdout = None
        if args.holdout:
            holdout = load_json(args.holdout)
            require(isinstance(holdout, dict), "holdout manifest must be a JSON object")
        if kit == "tuning":
            score_manifest = manifest
            score_holdout = holdout  # None scores validation only; a holdout takes the final read
        else:
            if holdout is not None:
                _require_disjoint(kit, manifest, holdout)
                score_manifest = holdout
                score_holdout = None
            else:
                score_manifest = manifest
                score_holdout = None

        cache_key = _cache_key(kit, args) if cache_path is not None else None
        rows: list[dict] | None = None
        loaded_from_cache = False
        if guard_mode and cache_path is not None and cache_key is not None:
            rows = _load_cached_rows(cache_path, cache_key)
            loaded_from_cache = rows is not None
        if rows is None:
            rows = read_rows(args)
        result = score(kit, score_manifest, rows, score_holdout)
        if cache_path is not None and cache_key is not None and not loaded_from_cache:
            _write_cached_rows(cache_path, cache_key, rows)
        guards = guard_failures(kit, score_manifest, rows, result, score_holdout)
        is_blind = args.holdout is not None
        if len(args.guard) == 1 and not args.all_guards and args.guards is None:
            guard_name = args.guard[0]
            require(guard_name in guards, f"unknown guard: {guard_name}; choose from {', '.join(guards)}", EXIT_USAGE)
            failures = guards[guard_name]
            visible_failures = (
                [f"{len(failures)} holdout failure(s) (details redacted)"]
                if (is_blind and failures)
                else failures
            )
            payload = {
                "ok": not failures,
                "kit": kit,
                "guard": guard_name,
                "failures": visible_failures,
                "score": result["score"],
            }
            if args.json:
                print(json.dumps(payload, indent=2, default=str))
            elif failures:
                print(f"guard {guard_name} failed: {'; '.join(visible_failures)}", file=sys.stderr)
            return EXIT_OK if not failures else EXIT_GUARD_FAIL
        if guard_mode:
            selected: list[str] = []
            for name in args.guard:
                if name not in selected:
                    selected.append(name)
            if args.guards is not None:
                parsed_guards = [part.strip() for part in args.guards.split(",") if part.strip()]
                require(bool(parsed_guards), "empty --guards list", EXIT_USAGE)
                for name in parsed_guards:
                    if name not in selected:
                        selected.append(name)
            if not selected:
                selected = list(guards.keys())
            for name in selected:
                require(name in guards, f"unknown guard: {name}; choose from {', '.join(guards)}", EXIT_USAGE)
            selected_failures = {
                name: ([f"{len(guards[name])} holdout failure(s) (details redacted)"] if is_blind else guards[name])
                for name in selected
                if guards[name]
            }
            ok = not selected_failures
            payload = {
                "ok": ok,
                "kit": kit,
                "guards": {name: not guards[name] for name in selected},
                "guard_failures": selected_failures,
                "score": result["score"],
            }
            if args.json:
                print(json.dumps(payload, indent=2, default=str))
            elif not ok:
                for name, failures in selected_failures.items():
                    print(f"guard {name} failed: {'; '.join(failures)}", file=sys.stderr)
            return EXIT_OK if ok else EXIT_GUARD_FAIL
        if is_blind:
            payload = {
                "ok": True,
                "kit": kit,
                "valid": True,
                "holdout": True,
                "score": result["score"],
                "metric": result["metric"],
                "direction": result["direction"],
                "unit": result["unit"],
                "guards": {name: not failures for name, failures in guards.items()},
                "guard_failures": {
                    name: [f"{len(failures)} holdout failure(s) (details redacted)"]
                    for name, failures in guards.items()
                    if failures
                },
            }
        else:
            payload = {
                "ok": True,
                "kit": kit,
                "valid": True,
                "sample": bool(manifest.get("sample")),
                "guards": {name: not failures for name, failures in guards.items()},
                "guard_failures": {name: failures for name, failures in guards.items() if failures},
                **result,
            }
        if args.json:
            print(json.dumps(payload, indent=2, default=str))
            return EXIT_OK
        for warning in result.get("warnings", []):
            print(f"warning: {warning}", file=sys.stderr)
        if kit == "flow-ux" and args.holdout is None and isinstance(result.get("per_flow"), dict):
            parts = []
            for fid, info in result["per_flow"].items():
                vis_s = f",vis={info['visual']:g}" if info["visual"] is not None else ""
                parts.append(f"{fid}={info['score']:g}(beh={info['behavioral']:g}{vis_s},steps={info['steps']}/{info['optimal_steps']})")
            print(f"FLOW_UX {' '.join(parts)}", file=sys.stderr)
        if args.holdout is None:
            for row_obj in _case_telemetry_rows(kit, result):
                print(json.dumps(row_obj, separators=(",", ":")))
        print(
            f"{kit}: {format_number(result['score'])} {result['unit']} "
            f"({result['direction']}); {result['metric']}",
            file=sys.stderr,
        )
        print(format_number(result["score"]))
        return EXIT_OK
    except Invalid as error:
        if not guard_mode and cache_path is not None:
            cache_path.unlink(missing_ok=True)
        err_msg = str(error)
        if args.holdout is not None:
            low = err_msg.lower()
            if "missing file:" in low or "cannot read " in low or "unknown guard:" in low or "manifest" in low or "disjoint" in low or "overlap" in low:
                pass
            elif "missing " in low or ("expected " in low and "trials" in low):
                err_msg = "missing holdout case(s) or trial(s) (IDs redacted)"
            else:
                err_msg = "holdout candidate output invalid (details redacted)"
        payload = {"ok": False, "kit": kit, "valid": False, "error": err_msg, "code": error.code}
        if args.json:
            print(json.dumps(payload, indent=2, default=str))
        else:
            print(f"{kit}: invalid: {err_msg}", file=sys.stderr)
        return error.code
    except KeyboardInterrupt:
        return EXIT_CANDIDATE


if __name__ == "__main__":
    print("This module is the shared kit core. Run a kit's score.py or preflight.py.", file=sys.stderr)
    raise SystemExit(EXIT_USAGE)
