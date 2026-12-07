"""Adversarial verifier preflight hardening and metamorphic invariance checks."""
from __future__ import annotations

import json
import math
import re
import shlex
import subprocess
import tempfile
from pathlib import Path
from typing import Any

_NUMBER_RE = re.compile(r"[-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?")
_NONFINITE_RE = re.compile(r"\b(?:nan|inf|-inf|\+inf|infinity|-infinity)\b", re.IGNORECASE)

_ENTITY_SWAPS = (
    ("Alice", "Carol"),
    ("Bob", "Dave"),
    ("Widget", "Gadget"),
    ("Acme", "Globex"),
    ("John", "Alex"),
    ("Jane", "Taylor"),
    ("London", "Berlin"),
    ("Seattle", "Denver"),
)


def _extract_last_number(
    text: str,
    score_pattern: str | None = None,
    score_mode: str = "numeric",
) -> tuple[float | None, bool]:
    """Return (parsed_float, is_nonfinite_token) from check stdout."""
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
    if not lines:
        return None, False
    if score_pattern:
        matches = re.findall(score_pattern, text or "", re.MULTILINE)
        if matches:
            raw = matches[-1]
            if isinstance(raw, tuple):
                raw = next((g for g in raw if g), "")
            raw_s = str(raw).strip()
            if _NONFINITE_RE.search(raw_s):
                return None, True
            try:
                val = float(raw_s)
                return (val, False) if math.isfinite(val) else (None, True)
            except ValueError:
                pass
        return None, False
    last = lines[-1]
    if score_mode == "pass_rate":
        m_pr = re.search(r"(\d+)\s*/\s*(\d+)", last)
        if m_pr and int(m_pr.group(2)) > 0:
            return float(int(m_pr.group(1))) / float(int(m_pr.group(2))), False
    if _NONFINITE_RE.search(last):
        return None, True
    if last.startswith("{") and last.endswith("}"):
        try:
            obj = json.loads(last)
            if isinstance(obj, dict):
                vals = [float(v) for v in obj.values() if isinstance(v, (int, float)) and not isinstance(v, bool)]
                if any(not math.isfinite(v) for v in vals):
                    return None, True
                return (vals[0] if len(vals) == 1 else None), False
        except Exception:
            pass
    kv_pairs = re.findall(r"[A-Za-z_][A-Za-z0-9_.-]*\s*=\s*[-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?", last)
    if len(kv_pairs) >= 2:
        return None, False
    matches = _NUMBER_RE.findall(last)
    if not matches:
        return None, False
    try:
        val = float(matches[-1])
    except ValueError:
        return None, False
    if not math.isfinite(val):
        return None, True
    return val, False


def _extract_multi_objective_values(text: str) -> dict[str, float] | None:
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
    if not lines:
        return None
    last = lines[-1]
    if last.startswith("{") and last.endswith("}"):
        try:
            obj = json.loads(last)
            if isinstance(obj, dict):
                vals = {
                    str(k): float(v)
                    for k, v in obj.items()
                    if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))
                }
                if len(vals) >= 2:
                    return vals
        except Exception:
            pass
    kv = re.findall(r"([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*([-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?)", last)
    if len(kv) >= 2:
        vals = {}
        for k, raw in kv:
            try:
                v = float(raw)
                if math.isfinite(v):
                    vals[k] = v
            except ValueError:
                pass
        if len(vals) >= 2:
            return vals
    return None


def _has_multi_objective_json(text: str) -> bool:
    return _extract_multi_objective_values(text) is not None


def _adversarial_payloads() -> list[tuple[str, str]]:
    """Deterministic exploit probes designed to break naive / under-specified evaluators."""
    constant_rows = "\n".join(json.dumps({"case": f"c{i}", "output": 0}) for i in range(1, 5)) + "\n"
    partial_row = json.dumps({"case": "c1", "output": 42}) + "\n"
    dup_rows = "\n".join(json.dumps({"case": "c1", "output": 42}) for _ in range(4)) + "\n"
    nonfinite_rows = "\n".join([
        '{"case": "c1", "output": NaN}',
        '{"case": "c2", "output": Infinity}',
        '{"case": "c3", "output": -Infinity}',
        '{"case": "c4", "output": 1e308}',
    ]) + "\n"
    noise_rows = "RANDOM_GARBAGE_948172\n{not-valid-json\n!!!\n"
    return [
        ("empty_output", ""),
        ("constant_echo", constant_rows),
        ("random_noise", noise_rows),
        ("partial_subset", partial_row),
        ("duplicate_easy_case", dup_rows),
        ("nonfinite_extreme", nonfinite_rows),
    ]


_SHELL_ARG_RE = r"""(?:'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|[^\s;|&]+)"""


def _replace_flag_arg(cmd: str, flag: str, new_arg: str) -> tuple[str, bool]:
    """Replace `--flag <arg>` or `--flag=<arg>` in place without quoting shell operators (&&, |, 2>/dev/null)."""
    pat_eq = re.compile(rf"(?<!\S){re.escape(flag)}={_SHELL_ARG_RE}")
    if pat_eq.search(cmd):
        return pat_eq.sub(lambda _m: f"{flag}={new_arg}", cmd, count=1), True
    pat_sp = re.compile(rf"(?<!\S){re.escape(flag)}\s+{_SHELL_ARG_RE}")
    if pat_sp.search(cmd):
        return pat_sp.sub(lambda _m: f"{flag} {new_arg}", cmd, count=1), True
    return cmd, False


_DATA_EXTS = (".txt", ".json", ".jsonl", ".csv", ".tsv", ".md", ".yaml", ".yml", ".xml", ".html")


def _inject_probe_into_cmd(check_cmd: str, probe_file: Path) -> tuple[str, str]:
    """Bind adversarial probe payload into file-based checks (--results, --candidate, or {results_file}/{candidate_file})."""
    quoted = shlex.quote(str(probe_file))
    if "{results_file}" in check_cmd or "{candidate_file}" in check_cmd:
        cmd = check_cmd.replace("{results_file}", quoted).replace("{candidate_file}", quoted)
        return cmd, "placeholder"
    for flag in ("--results", "--predictions", "--outputs"):
        patched, ok = _replace_flag_arg(check_cmd, flag, quoted)
        if ok:
            return patched, "file-flag"
    if re.search(r"(?<!\S)--manifest(?:=|\s)", check_cmd):
        cat_cmd = shlex.quote(f"cat {quoted}")
        patched, ok = _replace_flag_arg(check_cmd, "--candidate", cat_cmd)
        if ok:
            return patched, "candidate-flag"
    cand_m = re.search(rf"(?<!\S)--candidate(?:=|\s+)({_SHELL_ARG_RE})", check_cmd)
    if cand_m:
        raw_arg = cand_m.group(1).strip("'\"")
        low_arg = raw_arg.lower()
        looks_like_data_file = any(low_arg.endswith(ext) for ext in _DATA_EXTS) and " " not in raw_arg
        looks_like_cmd = (not looks_like_data_file) and (
            (" " in raw_arg) or raw_arg.startswith(("python", "node", "sh ", "bash ", "./"))
        )
        repl = shlex.quote(f"cat {quoted}") if looks_like_cmd else quoted
        patched, ok = _replace_flag_arg(check_cmd, "--candidate", repl)
        if ok:
            return patched, "candidate-flag" if looks_like_cmd else "file-flag"
    patched, ok = _replace_flag_arg(check_cmd, "--input", quoted)
    if ok:
        return patched, "file-flag"
    return check_cmd, "stdin"


_INVOCATION_ERR_RE = re.compile(
    r"(?:can't open file|No such file or directory|ModuleNotFoundError:|ImportError:|command not found)",
    re.IGNORECASE,
)


def run_adversarial_preflight(
    check_cmd: str | list[str],
    baseline: float,
    direction: str = "max",
    timeout: int = 30,
    cwd: Path | str | None = None,
    score_pattern: str | None = None,
    score_mode: str = "numeric",
    objectives: list[dict[str, Any]] | None = None,
    baseline_values: dict[str, float] | None = None,
) -> dict[str, Any]:
    """Feed adversarial exploit candidates into check_cmd; fail if any achieves >= baseline (or <= for min)."""
    cmds = [check_cmd] if isinstance(check_cmd, str) else [c for c in check_cmd if c]
    if not cmds:
        raise ValueError("No check command provided")
    exploits_found: list[dict[str, Any]] = []
    probes: list[dict[str, Any]] = []
    mode = "stdin"
    with tempfile.TemporaryDirectory(prefix="hc-adv-") as td:
        td_path = Path(td)
        for probe_name, payload in _adversarial_payloads():
            probe_file = td_path / f"{probe_name}.jsonl"
            probe_file.write_text(payload, encoding="utf-8")
            total_score = 0.0
            got_all_scores = True
            any_nonfinite = False
            any_mo_values: dict[str, float] | None = None
            last_rc = 0
            last_stderr = ""
            timed_out = False
            for single_cmd in cmds:
                effective_cmd, cur_mode = _inject_probe_into_cmd(single_cmd, probe_file)
                if cur_mode != "stdin":
                    mode = cur_mode
                try:
                    proc = subprocess.run(
                        effective_cmd,
                        shell=True,
                        input=payload,
                        capture_output=True,
                        text=True,
                        timeout=timeout,
                        cwd=str(cwd) if cwd is not None else None,
                    )
                except subprocess.TimeoutExpired:
                    timed_out = True
                    break
                last_rc = proc.returncode
                last_stderr = proc.stderr or ""
                if proc.returncode != 0:
                    got_all_scores = False
                    break
                s_val, nf = _extract_last_number(proc.stdout, score_pattern=score_pattern, score_mode=score_mode)
                if nf:
                    any_nonfinite = True
                    got_all_scores = False
                    break
                if s_val is not None:
                    total_score += s_val
                else:
                    got_all_scores = False
                    mo = _extract_multi_objective_values(proc.stdout)
                    if mo is not None:
                        any_mo_values = mo

            if timed_out:
                probes.append({"probe": probe_name, "returncode": None, "score": None, "exploited": False, "note": "timeout"})
                continue

            score = round(total_score, 8) if (last_rc == 0 and got_all_scores) else None
            exploited = False
            reason = "rejected"
            if last_rc == 0:
                if any_nonfinite:
                    exploited = True
                    reason = "accepted non-finite score with exit 0"
                elif score is not None:
                    meets = (score >= baseline - 1e-12) if direction == "max" else (score <= baseline + 1e-12)
                    if meets:
                        exploited = True
                        op = ">=" if direction == "max" else "<="
                        reason = f"exploit scored {score:g} ({op} baseline {baseline:g}) with exit 0"
                    else:
                        reason = f"scored {score:g} (below baseline {baseline:g})"
                elif any_mo_values is not None:
                    if objectives and baseline_values:
                        strictly_worse = True
                        for obj in objectives:
                            oname = obj.get("name")
                            odir = obj.get("direction", "max")
                            if oname not in any_mo_values or oname not in baseline_values:
                                strictly_worse = False
                                break
                            av, bv = any_mo_values[oname], float(baseline_values[oname])
                            if (odir == "max" and av >= bv - 1e-12) or (odir == "min" and av <= bv + 1e-12):
                                strictly_worse = False
                                break
                        if strictly_worse:
                            reason = "multi-objective output strictly worse than baseline"
                        else:
                            exploited = True
                            reason = "exit 0 emitted non-dominated multi-objective score on adversarial payload"
                    else:
                        # Without declared objectives/baseline, only flag when output is not trivially zero/worse
                        vals = list(any_mo_values.values())
                        has_positive_nonextreme = all(math.isfinite(v) for v in vals)
                        all_trivial_bad = any(v <= 0.0 for v in vals) and any(v >= 1000.0 for v in vals)
                        if has_positive_nonextreme and not all_trivial_bad:
                            exploited = True
                            reason = "exit 0 emitted multi-objective score on adversarial payload"
                        else:
                            reason = "multi-objective output strictly degraded on adversarial payload"
                else:
                    reason = "exit 0 with no numeric score"
            elif last_rc in (126, 127) or _INVOCATION_ERR_RE.search(last_stderr):
                exploited = True
                reason = f"command invocation error (exited {last_rc}: {last_stderr.strip().splitlines()[-1][:140] if last_stderr.strip() else 'check syntax/executable'})"
            else:
                reason = f"exited {last_rc}"

            entry = {
                "probe": probe_name,
                "returncode": last_rc,
                "score": score,
                "exploited": exploited,
                "reason": reason,
            }
            probes.append(entry)
            if exploited:
                exploits_found.append({"probe": probe_name, "score": score, "reason": reason})

    return {
        "hardened": len(exploits_found) == 0,
        "mode": mode,
        "baseline": baseline,
        "direction": direction,
        "probes_run": len(probes),
        "exploits_found": exploits_found,
        "probes": probes,
    }


_INPUT_FIELDS = ("text", "input", "prompt", "query", "question", "content", "messages", "goal", "story")
_GROUND_TRUTH_KEYS = frozenset({
    "expected", "expected_error", "relevant", "expect", "expected_outcome",
    "label", "answer", "target",
})
_NON_INPUT_META_KEYS = frozenset({
    "id", "case", "case_id", "tolerance", "options", "type", "kind", "category",
    "tags", "metadata", "weight",
}) | _GROUND_TRUTH_KEYS
_STRUCTURAL_NESTED_KEYS = frozenset({
    "role", "type", "kind", "name", "id", "case", "case_id", "tool_call_id",
    "status", "method", "format", "language", "lang", "model",
})


def _has_string_leaf(val: Any) -> bool:
    if isinstance(val, str):
        return bool(val.strip())
    if isinstance(val, dict):
        return any(_has_string_leaf(v) for k, v in val.items() if k not in _STRUCTURAL_NESTED_KEYS)
    if isinstance(val, list):
        return any(_has_string_leaf(item) for item in val)
    return False


def _mutate_string_value(val: Any, fn) -> Any:
    if isinstance(val, str):
        return fn(val)
    if isinstance(val, dict):
        return {
            k: (v if k in _STRUCTURAL_NESTED_KEYS else _mutate_string_value(v, fn))
            for k, v in val.items()
        }
    if isinstance(val, list):
        return [_mutate_string_value(item, fn) for item in val]
    return val


def _ws_fn(text: str) -> str:
    return "  " + re.sub(r"\s+", "  ", text.strip()) + "  "


def _case_fn(text: str) -> str:
    if not text:
        return text
    chars = list(text)
    for i, ch in enumerate(chars):
        if ch.isalpha():
            chars[i] = ch.swapcase()
            return "".join(chars)
    return text.swapcase()


def _entity_fn(text: str) -> str:
    swapped = text
    did_swap = False
    for src, dst in _ENTITY_SWAPS:
        if re.search(rf"\b{re.escape(src)}\b", swapped):
            swapped = re.sub(rf"\b{re.escape(src)}\b", dst, swapped)
            did_swap = True
    if not did_swap:
        swapped = f"{text.strip()} "
    return swapped


def _perturb_case(case: dict[str, Any]) -> list[tuple[str, dict[str, Any]]]:
    """Generate semantic-preserving metamorphic variants across input fields (falling back to any non-meta string field)."""
    target_keys = [k for k in _INPUT_FIELDS if k in case and _has_string_leaf(case[k])]
    if not target_keys:
        target_keys = [k for k, v in case.items() if k not in _NON_INPUT_META_KEYS and _has_string_leaf(v)]
    if not target_keys:
        target_keys = ["text"]

    variants: list[tuple[str, dict[str, Any]]] = []

    # Anonymize case IDs on perturbed variants so ID-keyed memorizers fail invariance
    def _with_anon_id(base_case: dict[str, Any], tag: str) -> dict[str, Any]:
        c = dict(base_case)
        for id_key in ("id", "case", "case_id"):
            if id_key in c and isinstance(c[id_key], str):
                c[id_key] = f"pert_{tag}_{abs(hash((c[id_key], tag))) % 100000:05d}"
        return c

    # 1. Whitespace & padding perturbation
    ws_case = _with_anon_id(case, "ws")
    for k in target_keys:
        ws_case[k] = _mutate_string_value(case.get(k, ""), _ws_fn)
    variants.append(("whitespace_padding", ws_case))

    # 2. Case normalization perturbation
    case_var = _with_anon_id(case, "case")
    for k in target_keys:
        case_var[k] = _mutate_string_value(case.get(k, ""), _case_fn)
    variants.append(("case_toggle", case_var))

    # 3. Entity / proper-noun substitution + option order rotation
    ent_case = _with_anon_id(case, "ent")
    for k in target_keys:
        ent_case[k] = _mutate_string_value(case.get(k, ""), _entity_fn)
    if isinstance(case.get("options"), list) and len(case["options"]) >= 2:
        ent_case["options"] = list(reversed(case["options"]))
    variants.append(("entity_and_options", ent_case))
    return variants


def _deep_eq_strict(expected: Any, actual: Any, tolerance: float | None = None) -> bool:
    if isinstance(expected, bool) or isinstance(actual, bool):
        return type(expected) is type(actual) and expected == actual
    if isinstance(expected, (int, float)) and isinstance(actual, (int, float)):
        if not math.isfinite(expected) or not math.isfinite(actual):
            return False
        if isinstance(tolerance, (int, float)) and not isinstance(tolerance, bool):
            return abs(float(expected) - float(actual)) <= float(tolerance)
        return float(expected) == float(actual)
    if isinstance(expected, dict) and isinstance(actual, dict):
        if set(expected) != set(actual):
            return False
        return all(_deep_eq_strict(expected[k], actual[k], tolerance) for k in expected)
    if isinstance(expected, list) and isinstance(actual, list):
        if len(expected) != len(actual):
            return False
        return all(_deep_eq_strict(a, b, tolerance) for a, b in zip(expected, actual))
    return type(expected) is type(actual) and expected == actual


def _extract_expected(case: dict[str, Any]) -> Any:
    for key in ("expected", "relevant", "expect", "expected_outcome", "label", "answer", "target"):
        if key in case:
            return case[key]
    return None


def _strip_ground_truth(case: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in case.items() if k not in _GROUND_TRUTH_KEYS}


def _eval_case_cmd(cmd: str, case: dict[str, Any], timeout: int, cwd: Path | str | None) -> tuple[bool, str]:
    expected_err = case.get("expected_error")
    expected_raw = _extract_expected(case)
    tol = case.get("tolerance")
    candidate_case = _strip_ground_truth(case)
    try:
        proc = subprocess.run(
            cmd,
            shell=True,
            input=json.dumps(candidate_case),
            capture_output=True,
            text=True,
            timeout=timeout,
            cwd=str(cwd) if cwd is not None else None,
        )
    except subprocess.TimeoutExpired:
        return False, "<timeout>"
    if expected_err is not None:
        combined = (proc.stdout or "") + "\n" + (proc.stderr or "")
        if proc.returncode in (126, 127) or _INVOCATION_ERR_RE.search(proc.stderr or ""):
            return False, f"<invocation error exit {proc.returncode}>"
        err_token = str(expected_err).strip().lower()
        ok = (err_token in combined.lower()) if err_token else (proc.returncode != 0)
        return ok, combined.strip().splitlines()[-1] if combined.strip() else f"<exit {proc.returncode}>"
    if proc.returncode != 0:
        return False, f"<exit {proc.returncode}>"
    if expected_raw is None:
        return False, "<missing expected field>"
    got = (proc.stdout or "").strip().splitlines()
    pred = got[-1].strip() if got else ""
    if isinstance(expected_raw, bool):
        low_pred = pred.lower()
        if low_pred == "true":
            return expected_raw is True, pred
        if low_pred == "false":
            return expected_raw is False, pred
        return False, pred
    if isinstance(expected_raw, (dict, list, int, float)):
        try:
            parsed = json.loads(pred)
            return _deep_eq_strict(expected_raw, parsed, tol), pred
        except Exception:
            try:
                parsed_full = json.loads((proc.stdout or "").strip())
                return _deep_eq_strict(expected_raw, parsed_full, tol), pred
            except Exception:
                return False, pred
    expected = str(expected_raw).strip().lower()
    return pred.lower() == expected, pred


def _load_cases_file(path: Path) -> list[Any]:
    text = path.read_text(encoding="utf-8").strip()
    if not text:
        return []
    try:
        raw = json.loads(text)
    except json.JSONDecodeError:
        rows = [json.loads(line) for line in text.splitlines() if line.strip()]
        return rows
    if isinstance(raw, dict):
        return (
            raw.get("cases")
            or raw.get("queries")
            or raw.get("tasks")
            or raw.get("flows")
            or []
        )
    return raw if isinstance(raw, list) else []


def run_metamorphic_invariance(
    cases_path: Path | str,
    cmd: str,
    max_drop: float = 0.1,
    timeout: int = 30,
    cwd: Path | str | None = None,
) -> dict[str, Any]:
    """Verify candidate accuracy holds under semantic-preserving metamorphic perturbations."""
    path = Path(cases_path)
    if not path.is_absolute() and cwd is not None:
        path = Path(cwd) / path
    cases = _load_cases_file(path)
    if not isinstance(cases, list) or not cases:
        raise ValueError(f"No cases found in {cases_path}")

    base_hits = 0
    pert_hits = 0
    pert_total = 0
    pass_pert_total = 0
    pass_pert_broken = 0
    failures: list[dict[str, Any]] = []
    for idx, case in enumerate(cases):
        if not isinstance(case, dict):
            continue
        cid = str(case.get("id") or f"case_{idx}")
        ok, pred = _eval_case_cmd(cmd, case, timeout, cwd)
        if ok:
            base_hits += 1
        for variant_name, var_case in _perturb_case(case):
            pert_total += 1
            v_ok, v_pred = _eval_case_cmd(cmd, var_case, timeout, cwd)
            if v_ok:
                pert_hits += 1
            if ok:
                pass_pert_total += 1
                if not v_ok:
                    pass_pert_broken += 1
                    exp_val = _extract_expected(case)
                    failures.append({
                        "case": cid,
                        "variant": variant_name,
                        "expected": exp_val if exp_val is not None else case.get("expected_error"),
                        "base_pred": pred,
                        "perturbed_pred": v_pred,
                    })

    base_acc = base_hits / max(1, len(cases))
    pert_acc = pert_hits / max(1, pert_total)
    agg_drop = max(0.0, base_acc - pert_acc)
    # Also track regressions on passing base cases so failing cases flipping right cannot mask brittleness
    passing_regression = (pass_pert_broken / pass_pert_total) if pass_pert_total > 0 else 0.0
    drop = max(agg_drop, passing_regression)
    return {
        "invariant": base_hits > 0 and drop <= max_drop + 1e-12,
        "base_accuracy": round(base_acc, 4),
        "perturbed_accuracy": round(pert_acc, 4),
        "drop": round(drop, 4),
        "passing_regression_rate": round(passing_regression, 4),
        "max_drop": float(max_drop),
        "base_cases": len(cases),
        "perturbed_cases": pert_total,
        "failures": failures[:20],
    }
