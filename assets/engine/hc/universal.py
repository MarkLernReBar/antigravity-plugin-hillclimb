"""Universal multi-format verifier output parser (JUnit, pytest, Vitest/Jest JSON, TAP, Go, Cargo, Lighthouse, JSONL, MO JSON)."""
from __future__ import annotations

import json
import math
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

SUPPORTED_FORMATS = (
    "auto", "junit", "pytest", "jest", "tap", "go", "cargo", "lighthouse", "jsonl", "numeric",
)

_PYTEST_NODE_RE = re.compile(r"^([^\s:]+::[^\s]+)\s+(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\b")
_PYTEST_SUMMARY_RE = re.compile(r"(\d+)\s+(passed|failed|error|errors|skipped)\b", re.I)
_TAP_LINE_RE = re.compile(r"^(ok|not ok)\s+(\d+)(?:\s*-\s*(.+?))?(?:\s*#\s*(SKIP|TODO).*)?$")
_NODE_TEST_RE = re.compile(r"^\s*(✔|✖)\s+(.+?)\s+\(([0-9.]+)ms\)\s*$")
_CARGO_LINE_RE = re.compile(r"^test\s+([A-Za-z0-9_:/.-]+)\s+\.\.\.\s+(ok|FAILED|ignored)\b")
_CARGO_SUMMARY_RE = re.compile(r"test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed", re.I)


def _clean_num(v: Any) -> float | None:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    f = float(v)
    return f if math.isfinite(f) else None


def _parse_junit(text: str) -> dict[str, Any] | None:
    stripped = text.strip()
    idx = stripped.find("<")
    if idx < 0:
        return None
    xml_text = stripped[idx:]
    if "<testsuite" not in xml_text and "<testsuites" not in xml_text:
        return None
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return None
    cases: list[dict[str, Any]] = []
    for tc in root.iter("testcase"):
        cls = (tc.attrib.get("classname") or "").strip()
        name = (tc.attrib.get("name") or "").strip() or f"case_{len(cases) + 1}"
        cid = f"{cls}::{name}" if cls else name
        dur = _clean_num(float(tc.attrib["time"]) * 1000.0) if tc.attrib.get("time") and tc.attrib["time"].replace(".", "", 1).isdigit() else None
        skipped = tc.find("skipped") is not None
        if skipped:
            continue
        fail_el = tc.find("failure")
        err_el = tc.find("error")
        passed = fail_el is None and err_el is None
        err_cls = None
        if fail_el is not None:
            err_cls = (fail_el.attrib.get("type") or fail_el.attrib.get("message") or "assertion_failure").strip()[:80]
        elif err_el is not None:
            err_cls = (err_el.attrib.get("type") or err_el.attrib.get("message") or "runtime_error").strip()[:80]
        cases.append({
            "case_id": cid,
            "passed": passed,
            "score": 1.0 if passed else 0.0,
            "latency_ms": dur,
            "error_class": err_cls,
            "slice": cls.split(".")[0] if cls else None,
        })
    if not cases:
        return None
    passed_n = sum(1 for c in cases if c["passed"])
    return {"format": "junit", "score": float(passed_n), "pass_rate": round(passed_n / len(cases), 6), "cases": cases}


def _parse_jest_vitest(text: str) -> dict[str, Any] | None:
    stripped = text.strip()
    start = stripped.find("{")
    if start < 0:
        return None
    try:
        obj = json.loads(stripped[start:])
    except ValueError:
        return None
    if not isinstance(obj, dict) or not isinstance(obj.get("testResults"), list):
        return None
    cases: list[dict[str, Any]] = []
    for suite in obj["testResults"]:
        if not isinstance(suite, dict):
            continue
        suite_name = Path(str(suite.get("name") or "suite")).name
        assertions = suite.get("assertionResults") or []
        if not isinstance(assertions, list):
            continue
        for ar in assertions:
            if not isinstance(ar, dict):
                continue
            status = str(ar.get("status") or "").lower()
            if status in ("pending", "skipped", "todo"):
                continue
            title = str(ar.get("fullName") or ar.get("title") or f"test_{len(cases) + 1}").strip()
            passed = status == "passed"
            dur = _clean_num(ar.get("duration"))
            msgs = ar.get("failureMessages") or []
            err_cls = None
            if not passed:
                first_msg = str(msgs[0]).splitlines()[0].strip() if msgs else "test_failed"
                err_cls = first_msg[:80] or "test_failed"
            cases.append({
                "case_id": f"{suite_name}::{title}",
                "passed": passed,
                "score": 1.0 if passed else 0.0,
                "latency_ms": dur,
                "error_class": err_cls,
                "slice": suite_name,
            })
    if not cases:
        num_passed = _clean_num(obj.get("numPassedTests"))
        num_failed = _clean_num(obj.get("numFailedTests"))
        if num_passed is not None or num_failed is not None:
            p = int(num_passed or 0)
            f = int(num_failed or 0)
            total = p + f
            return {"format": "jest", "score": float(p), "pass_rate": round(p / total, 6) if total > 0 else 0.0, "cases": []}
        return None
    passed_n = sum(1 for c in cases if c["passed"])
    return {"format": "jest", "score": float(passed_n), "pass_rate": round(passed_n / len(cases), 6), "cases": cases}


def _parse_lighthouse(text: str) -> dict[str, Any] | None:
    stripped = text.strip()
    start = stripped.find("{")
    if start < 0:
        return None
    try:
        obj = json.loads(stripped[start:])
    except ValueError:
        return None
    if not isinstance(obj, dict) or not isinstance(obj.get("categories"), dict):
        return None
    cats = obj["categories"]
    if not any(k in cats for k in ("performance", "accessibility", "best-practices", "seo")):
        return None
    cases: list[dict[str, Any]] = []
    values: dict[str, float] = {}
    for key, cat in cats.items():
        if not isinstance(cat, dict):
            continue
        sc = _clean_num(cat.get("score"))
        if sc is None:
            continue
        pct = round(sc * 100.0, 2)
        values[key] = pct
        cases.append({
            "case_id": f"lighthouse:{key}",
            "passed": pct >= 90.0,
            "score": pct,
            "latency_ms": None,
            "error_class": None if pct >= 90.0 else f"low_{key}",
            "slice": key,
        })
    if not cases:
        return None
    primary = values.get("performance", sum(values.values()) / len(values))
    return {"format": "lighthouse", "score": float(primary), "values": values, "cases": cases}


def _parse_go_json(text: str) -> dict[str, Any] | None:
    cases: list[dict[str, Any]] = []
    seen = False
    for raw in text.splitlines():
        line = raw.strip()
        if not (line.startswith("{") and line.endswith("}")):
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict) or "Action" not in obj or ("Package" not in obj and "Test" not in obj):
            continue
        seen = True
        action = str(obj.get("Action") or "").lower()
        test_name = obj.get("Test")
        if not test_name or action not in ("pass", "fail"):
            continue
        pkg = str(obj.get("Package") or "pkg")
        elapsed = _clean_num(obj.get("Elapsed"))
        passed = action == "pass"
        cases.append({
            "case_id": f"{pkg}::{test_name}",
            "passed": passed,
            "score": 1.0 if passed else 0.0,
            "latency_ms": round(elapsed * 1000.0, 3) if elapsed is not None else None,
            "error_class": None if passed else "go_test_fail",
            "slice": pkg.split("/")[-1],
        })
    if not seen or not cases:
        return None
    passed_n = sum(1 for c in cases if c["passed"])
    return {"format": "go", "score": float(passed_n), "pass_rate": round(passed_n / len(cases), 6), "cases": cases}


def _parse_pytest(text: str) -> dict[str, Any] | None:
    cases: list[dict[str, Any]] = []
    for raw in text.splitlines():
        m = _PYTEST_NODE_RE.match(raw.strip())
        if not m:
            continue
        cid, status = m.group(1), m.group(2).upper()
        if status in ("SKIPPED", "XFAIL"):
            continue
        passed = status in ("PASSED", "XPASS")
        sl = cid.split("::")[0]
        cases.append({
            "case_id": cid,
            "passed": passed,
            "score": 1.0 if passed else 0.0,
            "latency_ms": None,
            "error_class": None if passed else f"pytest_{status.lower()}",
            "slice": Path(sl).name,
        })
    if cases:
        passed_n = sum(1 for c in cases if c["passed"])
        return {"format": "pytest", "score": float(passed_n), "pass_rate": round(passed_n / len(cases), 6), "cases": cases}
    # Summary-only pytest fallback (e.g. `pytest -q`: "12 passed, 2 failed in 0.41s")
    counts: dict[str, int] = {}
    for raw in reversed(text.splitlines()):
        if "passed" in raw.lower() or "failed" in raw.lower():
            for num_s, kind in _PYTEST_SUMMARY_RE.findall(raw):
                k = "error" if kind.lower() == "errors" else kind.lower()
                counts[k] = counts.get(k, 0) + int(num_s)
            if counts:
                break
    if counts and ("passed" in counts or "failed" in counts):
        passed_n = counts.get("passed", 0)
        failed_n = counts.get("failed", 0) + counts.get("error", 0)
        total = passed_n + failed_n
        return {
            "format": "pytest",
            "score": float(passed_n),
            "pass_rate": round(passed_n / total, 6) if total > 0 else 0.0,
            "cases": [],
        }
    return None


def _parse_cargo(text: str) -> dict[str, Any] | None:
    cases: list[dict[str, Any]] = []
    for raw in text.splitlines():
        m = _CARGO_LINE_RE.match(raw.strip())
        if not m:
            continue
        cid, status = m.group(1), m.group(2)
        if status == "ignored":
            continue
        passed = status == "ok"
        cases.append({
            "case_id": cid,
            "passed": passed,
            "score": 1.0 if passed else 0.0,
            "latency_ms": None,
            "error_class": None if passed else "cargo_test_failed",
            "slice": cid.split("::")[0] if "::" in cid else None,
        })
    if not cases:
        for raw in reversed(text.splitlines()):
            ms = _CARGO_SUMMARY_RE.search(raw)
            if ms:
                p, f = int(ms.group(1)), int(ms.group(2))
                total = p + f
                return {"format": "cargo", "score": float(p), "pass_rate": round(p / total, 6) if total > 0 else 0.0, "cases": []}
        return None
    passed_n = sum(1 for c in cases if c["passed"])
    return {"format": "cargo", "score": float(passed_n), "pass_rate": round(passed_n / len(cases), 6), "cases": cases}


def _parse_tap_or_node(text: str) -> dict[str, Any] | None:
    cases: list[dict[str, Any]] = []
    for raw in text.splitlines():
        m_node = _NODE_TEST_RE.match(raw)
        if m_node:
            passed = m_node.group(1) == "✔"
            cid = m_node.group(2).strip()
            dur = _clean_num(float(m_node.group(3)))
            cases.append({
                "case_id": cid,
                "passed": passed,
                "score": 1.0 if passed else 0.0,
                "latency_ms": dur,
                "error_class": None if passed else "test_failed",
                "slice": None,
            })
            continue
        m_tap = _TAP_LINE_RE.match(raw.strip())
        if m_tap:
            if m_tap.group(4) in ("SKIP", "TODO"):
                continue
            passed = m_tap.group(1) == "ok"
            cid = (m_tap.group(3) or f"tap_{m_tap.group(2)}").strip()
            cases.append({
                "case_id": cid,
                "passed": passed,
                "score": 1.0 if passed else 0.0,
                "latency_ms": None,
                "error_class": None if passed else "tap_not_ok",
                "slice": None,
            })
    if not cases:
        return None
    passed_n = sum(1 for c in cases if c["passed"])
    return {"format": "tap", "score": float(passed_n), "pass_rate": round(passed_n / len(cases), 6), "cases": cases}


def _parse_jsonl(text: str, direction: str = "max") -> dict[str, Any] | None:
    cases: list[dict[str, Any]] = []
    for raw in text.splitlines():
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
        for k in ("case_id", "case", "id"):
            if obj.get(k) is not None:
                cid = str(obj[k]).strip()
                break
        if not cid:
            continue
        sc = _clean_num(obj.get("score"))
        rp = obj.get("passed")
        if isinstance(rp, bool):
            passed = rp
        elif sc is not None:
            passed = (sc <= 0) if direction == "min" else (sc > 0)
        else:
            passed = False
        cases.append({
            "case_id": cid,
            "passed": passed,
            "score": sc if sc is not None else (1.0 if passed else 0.0),
            "latency_ms": _clean_num(obj.get("latency_ms")),
            "error_class": str(obj["error_class"]).strip() if obj.get("error_class") else None,
            "slice": str(obj.get("slice") or obj.get("category") or obj.get("tag") or "").strip() or None,
            "stage": str(obj.get("stage") or obj.get("failure_stage") or "").strip() or None,
            "cost_usd": _clean_num(obj.get("cost_usd")),
        })
    if not cases:
        return None
    score = sum(c["score"] for c in cases)
    passed_n = sum(1 for c in cases if c["passed"])
    return {"format": "jsonl", "score": round(score, 6), "pass_rate": round(passed_n / len(cases), 6), "cases": cases}


def parse_universal_output(
    output_text: str,
    *,
    fmt: str = "auto",
    direction: str = "max",
    metric: str = "passed",
) -> dict[str, Any] | None:
    """Parse any standard test/eval runner output into a canonical score + per-case telemetry list."""
    fmt_l = (fmt or "auto").strip().lower()
    if fmt_l not in SUPPORTED_FORMATS:
        raise ValueError(f"Unsupported score format {fmt!r}; choose from {', '.join(SUPPORTED_FORMATS)}")
    text = output_text or ""
    parsers: dict[str, Any] = {
        "junit": _parse_junit,
        "jest": _parse_jest_vitest,
        "lighthouse": _parse_lighthouse,
        "go": _parse_go_json,
        "pytest": _parse_pytest,
        "cargo": _parse_cargo,
        "tap": _parse_tap_or_node,
        "jsonl": lambda t: _parse_jsonl(t, direction=direction),
    }
    if fmt_l != "auto" and fmt_l != "numeric":
        res = parsers[fmt_l](text)
        if res is not None and metric == "rate" and "pass_rate" in res:
            res["score"] = float(res["pass_rate"])
        return res

    if fmt_l == "auto":
        for name in ("junit", "jest", "lighthouse", "go", "jsonl", "cargo", "pytest", "tap"):
            res = parsers[name](text)
            if res is not None:
                if metric == "rate" and "pass_rate" in res:
                    res["score"] = float(res["pass_rate"])
                return res
    return None


def format_jsonl_cases(cases: list[dict[str, Any]]) -> str:
    return "\n".join(json.dumps(c) for c in cases)


def main(argv: list[str] | None = None) -> int:
    import argparse

    p = argparse.ArgumentParser(description="Universal verifier output adapter for Hill Climb.")
    p.add_argument("--cmd", help="Command to execute and parse (reads stdin when omitted)")
    p.add_argument("--format", dest="fmt", default="auto", choices=SUPPORTED_FORMATS)
    p.add_argument("--direction", default="max", choices=("max", "min"))
    p.add_argument("--metric", default="passed", choices=("passed", "rate"))
    p.add_argument("--emit-jsonl", action="store_true", help="Emit canonical JSONL per-case rows before the final score")
    p.add_argument("--json", action="store_true", help="Emit full parsed JSON report")
    args = p.parse_args(argv)

    if args.cmd:
        proc = subprocess.run(args.cmd, shell=True, capture_output=True, text=True)
        raw = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
    else:
        raw = sys.stdin.read()

    parsed = parse_universal_output(raw, fmt=args.fmt, direction=args.direction, metric=args.metric)
    if parsed is None:
        sys.stderr.write("hc/universal.py: could not detect a structured test/eval output format.\n")
        return 2
    if args.json:
        print(json.dumps(parsed, indent=2))
        return 0
    if args.emit_jsonl and parsed.get("cases"):
        print(format_jsonl_cases(parsed["cases"]))
    sc = parsed["score"]
    print(int(sc) if float(sc).is_integer() else round(float(sc), 6))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
