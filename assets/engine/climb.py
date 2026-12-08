#!/usr/bin/env python3
"""Keep score for a hill climb.

The agent edits code. This script runs the check, decides keep or undo,
commits kept steps, and writes the log. The model never grades itself.
"""

import argparse
import fcntl
import fnmatch
import hashlib
import io
import json
import math
import os
import re
import shlex
import shutil
import signal
import statistics
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.dont_write_bytecode = True
_ENGINE_DIR = str(Path(__file__).resolve().parent)
if _ENGINE_DIR not in sys.path:
    sys.path.insert(0, _ENGINE_DIR)
from hc import adversarial as hc_adversarial  # noqa: E402
from hc import archive as hc_archive  # noqa: E402
from hc import attest as hc_attest  # noqa: E402
from hc import cassette as hc_cassette  # noqa: E402
from hc import compass as hc_compass  # noqa: E402
from hc import diagnose as hc_diagnose  # noqa: E402
from hc import forge as hc_forge  # noqa: E402
from hc import generalize as hc_generalize  # noqa: E402
from hc import pareto as hc_pareto  # noqa: E402
from hc import sandbox as hc_sandbox  # noqa: E402
from hc import stats as hc_stats  # noqa: E402
from hc import telemetry as hc_telemetry  # noqa: E402
from hc import turbo as hc_turbo  # noqa: E402
from hc import universal as hc_universal  # noqa: E402

ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
NUMBER = re.compile(r"[-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?")
BARS = "▁▂▃▄▅▆▇█"
STALL = 3
PLATEAU = 5
BUNDLED_DIFF_LINES = 150
MEGA_DIFF_LINES = 250
STALL_MAX_DIFF_LINES = 350
SMALL_N_LIMIT = 25
LOW_TRANSFER_RATIO = 0.30
SLOW_CHECK_PROBE_SECONDS = 120
SLOW_CHECK_RACE_SECONDS = 60
NOTES_STALE_STEPS = 3
HOLDOUT_CHECKPOINT_KEPT = 3
MAX_RACE_LANES = 4
RACE_LANE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$")
AUTO_LINK_PATHS = (".venv", "venv", "node_modules", ".env", ".env.local")
FILE_LIMIT = 512_000
KIT_LIMIT = 2_000_000
COMMIT_LIMIT = 10_000_000
STATE_WARN = 200_000_000
KIT_KEYS = ("name", "goal", "check", "probe", "probe_target", "val", "select_on", "serial_splits", "direction", "objectives", "guards", "holdout", "holdout_every", "holdout_target", "holdout_target_text", "holdout_vault", "holdout_budget", "stat_test", "alpha", "race_early_stop", "auto_min_gain", "thresholdout", "thresholdout_tol", "thresholdout_noise", "prefer_simpler", "score_format", "slice_floor", "lock", "runs", "paired", "min_gain", "timeout", "after", "max_steps", "max_hours", "hard", "repos", "score", "baseline", "score_mode", "holdout_once", "race_clone", "race_link", "race_exclude")
LEGACY_SCORE_MODE = "failure-count"
SCORE_MODES = ("numeric", LEGACY_SCORE_MODE)
SELECT_MODES = ("dev", "val", "min")
SLOW_STEP = 120
MORE = "Stop and report. If the user gives more, run: climb.py budget --hours N, --steps N, or --off"

_ACTIVE_LOCK = threading.Lock()
_ACTIVE_PGS = set()
_RUN_LOG_LOCK = threading.Lock()
_RUN_LOG_MAX_BYTES = 128_000


def _reset_run_log(log_path, header=None):
    if log_path is None:
        return
    try:
        log_path = Path(log_path)
        log_path.parent.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%H:%M:%S")
        initial = f"[{stamp}] {header}\n" if header else ""
        with _RUN_LOG_LOCK:
            log_path.write_text(initial, encoding="utf-8")
    except OSError:
        pass


def _append_run_log(log_path, text, prefix=""):
    if log_path is None or not text:
        return
    try:
        clean = ANSI.sub("", str(text)).replace("\r\n", "\n")
        lines = []
        stamp = time.strftime("%H:%M:%S")
        for raw in clean.split("\n"):
            part = raw.rstrip("\r").split("\r")[-1].strip()
            if not part:
                continue
            lines.append(f"[{stamp}] {prefix}{part[:240]}\n")
        if not lines:
            return
        p = Path(log_path)
        with _RUN_LOG_LOCK:
            if p.exists() and p.stat().st_size > _RUN_LOG_MAX_BYTES:
                tail_text = "\n".join(p.read_text(errors="replace").splitlines()[-80:]) + "\n"
                p.write_text(tail_text + "".join(lines), encoding="utf-8")
            else:
                with p.open("a", encoding="utf-8") as handle:
                    handle.writelines(lines)
                    handle.flush()
    except OSError:
        pass


class Fail(Exception):
    pass


class Interrupted(BaseException):
    def __init__(self, signum):
        super().__init__(f"interrupted by signal {signum}")
        self.signum = signum


def _kill_pg(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        pass


def kill_active_pgs():
    with _ACTIVE_LOCK:
        pids = list(_ACTIVE_PGS)
    for pid in pids:
        _kill_pg(pid)


def git(*args, check=True, cwd=None):
    result = subprocess.run(["git", *args], capture_output=True, text=True, cwd=cwd)
    if check and result.returncode:
        raise Fail(f"git {' '.join(args)} failed: {result.stderr.strip()}")
    return result.stdout.strip()


def repo():
    return Path(git("rev-parse", "--show-toplevel"))


def climbs_dir():
    return repo() / ".hill-climb"


def checkouts(card):
    return [repo(), *(Path(extra["path"]) for extra in card.get("repos", []))]


def resolve(name):
    if name:
        folder = climbs_dir() / name
        if not (folder / "card.json").is_file():
            raise Fail(f"No climb named {name!r}. Run: climb.py list")
        return folder
    found = sorted(path.parent for path in climbs_dir().glob("*/card.json"))
    if len(found) == 1:
        return found[0]
    if len(found) > 1:
        branch = git("branch", "--show-current", check=False)
        if branch:
            if branch.startswith("climb/"):
                candidate = climbs_dir() / branch[len("climb/"):]
                if (candidate / "card.json").is_file():
                    return candidate
            matching = []
            for folder in found:
                try:
                    card = json.loads((folder / "card.json").read_text())
                    if card.get("branch") == branch:
                        matching.append(folder)
                except (OSError, json.JSONDecodeError):
                    pass
            if len(matching) == 1:
                return matching[0]
        names = ", ".join(folder.name for folder in found)
        raise Fail(f"Name the climb ({names}). Run: climb.py list")
    raise Fail("No climb yet. Run: climb.py init")


def score_mode(card):
    """A card saved before --score-mode existed keeps the old reading: an absent summary is 0."""
    mode = card.get("score_mode") or LEGACY_SCORE_MODE
    if mode not in SCORE_MODES:
        raise Fail(f"The card says score mode {mode!r}, which this climb.py does not know. Use one of: {', '.join(SCORE_MODES)}")
    return mode


def select_mode(card):
    mode = card.get("select_on") or "dev"
    if mode not in SELECT_MODES:
        raise Fail(f"The card says select_on {mode!r}, which this climb.py does not know. Use one of: {', '.join(SELECT_MODES)}")
    return mode


def select_score(card, dev_score, val_score):
    mode = select_mode(card)
    if mode == "val":
        if val_score is None:
            raise Fail("--select-on val requires a validation score from --val")
        return val_score
    if mode == "min":
        if val_score is None:
            raise Fail("--select-on min requires a validation score from --val")
        return min(dev_score, val_score) if card["direction"] == "max" else max(dev_score, val_score)
    return dev_score


def _splits_parallel(card):
    """Run --check (dev) and --val concurrently unless opted out via --serial-splits or env."""
    if card.get("serial_splits"):
        return False
    if os.environ.get("HILLCLIMB_SERIAL_SPLITS", "").strip().lower() in ("1", "true", "yes"):
        return False
    return True


def _dev_cannot_beat_best(card, dev_score, best):
    """Under select_on=min, min(dev, val) cannot beat best when dev alone fails the gain threshold."""
    if select_mode(card) != "min" or best is None:
        return False
    need = threshold(card.get("min_gain") or "0", best)
    eps = 1e-12 * max(1.0, abs(best))
    if card["direction"] == "max":
        return not (dev_score >= best + need - eps and dev_score > best + eps)
    return not (dev_score <= best - need + eps and dev_score < best - eps)


def _probe_target_failed(card, probe_res):
    """Return error string if card['probe_target'] is set and probe output regressed below it."""
    pt = card.get("probe_target")
    if pt is None or probe_res is None:
        return None
    ps = read_score(probe_res, None, score_mode(card))
    if ps is None or not math.isfinite(ps):
        return f"probe output had no finite score (required >= {number(pt)})"
    eps = 1e-12 * max(1.0, abs(float(pt)))
    direction = card.get("direction") or "max"
    failed = (ps < float(pt) - eps) if direction == "max" else (ps > float(pt) + eps)
    if failed:
        op = "<" if direction == "max" else ">"
        return f"probe score {number(ps)} {op} probe_target {number(pt)}"
    return None


def _split_tag(card, dev_score, val_score, val_skipped=None):
    if val_skipped:
        return f" [select={select_mode(card)} | dev={number(dev_score)}, val=skipped]"
    if val_score is None:
        return ""
    return f" [select={select_mode(card)} | dev={number(dev_score)}, val={number(val_score)}]"


def load(folder):
    card = json.loads((folder / "card.json").read_text())
    if isinstance(card["check"], str):
        card["check"] = [card["check"]]
    card["score"] = card.get("score") or []
    score_mode(card)
    select_mode(card)
    return card


def save(folder, card):
    (folder / "card.json").write_text(json.dumps(card, indent=2) + "\n")


def append(folder, row):
    row = {"time": time.strftime("%Y-%m-%d %H:%M:%S"), **row}
    with (folder / "log.jsonl").open("a") as handle:
        handle.write(json.dumps(row) + "\n")
    return row


def rows(folder):
    path = folder / "log.jsonl"
    if not path.exists():
        return []
    items = []
    for lineno, line in enumerate(path.read_text().splitlines(), 1):
        if not line.strip():
            continue
        try:
            item = json.loads(line)
        except json.JSONDecodeError as error:
            raise Fail(f"Corrupt JSON in {path} at line {lineno}: {error.msg}") from None
        if not isinstance(item, dict):
            raise Fail(f"Corrupt log entry in {path} at line {lineno}: expected JSON object")
        items.append(item)
    return items


def tail(text, lines=15):
    return "\n".join(text.strip().splitlines()[-lines:])


_ERROR_SIGNAL_RE = re.compile(
    r"\b(?:INFRA_INVALID|INTEGRITY_FAIL|OVERALL_FLOOR_FAIL|ERROR|FAIL(?:ED)?|EXCEPTION|TRACEBACK|ASSERTIONERROR|TIMEOUT|TIMED\s+OUT|INVALID)\b",
    re.IGNORECASE,
)


def _clean_lines(text):
    clean = ANSI.sub("", text or "")
    out = []
    for line in clean.splitlines():
        part = line.rstrip("\r").split("\r")[-1].strip()
        if part:
            out.append(part)
    return out


def _pick_reason_line(stdout, stderr):
    """Pick the highest-signal error line (preferring structured stdout diagnostics over noisy stderr logs)."""
    out_lines = _clean_lines(stdout)
    err_lines = _clean_lines(stderr)
    for bucket in (out_lines, err_lines):
        for line in reversed(bucket):
            if NUMBER.fullmatch(line):
                continue
            if _ERROR_SIGNAL_RE.search(line):
                return line[:160]
    for line in reversed(out_lines):
        if not NUMBER.fullmatch(line):
            return line[:160]
    for line in reversed(err_lines):
        if not NUMBER.fullmatch(line):
            return line[:160]
    return ""


def failure_excerpt(result, lines=12):
    out_tail = tail(ANSI.sub("", result.stdout or ""), lines)
    err_tail = tail(ANSI.sub("", result.stderr or ""), lines)
    if out_tail and err_tail:
        return f"[stderr]\n{err_tail}\n[stdout]\n{out_tail}"
    return out_tail or err_tail


def _decode_pipe(data):
    if not data:
        return ""
    text = data.decode("utf-8", errors="replace") if isinstance(data, bytes) else data
    return text.replace("\r\n", "\n")


def _run(command, timeout, env=None, cwd=None, log_path=None, log_prefix=""):
    run_env = None
    if env is not None:
        run_env = os.environ.copy()
        for key, value in env.items():
            if value is None:
                run_env.pop(key, None)
            else:
                run_env[key] = value
    process = subprocess.Popen(
        command, shell=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        start_new_session=True, env=run_env, cwd=str(cwd) if cwd is not None else None,
    )
    with _ACTIVE_LOCK:
        _ACTIVE_PGS.add(process.pid)
    try:
        if log_path is None:
            try:
                raw_out, raw_err = process.communicate(timeout=timeout)
                stdout, stderr = _decode_pipe(raw_out), _decode_pipe(raw_err)
                return subprocess.CompletedProcess(command, process.returncode, stdout, stderr), stdout, stderr
            except subprocess.TimeoutExpired:
                _kill_pg(process.pid)
                try:
                    raw_out, raw_err = process.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    raw_out, raw_err = b"", b""
                return None, _decode_pipe(raw_out), _decode_pipe(raw_err)

        out_chunks, err_chunks = [], []

        def _drain(pipe, chunks):
            if pipe is None:
                return
            try:
                for raw_line in iter(pipe.readline, b""):
                    decoded = _decode_pipe(raw_line)
                    chunks.append(decoded)
                    _append_run_log(log_path, decoded, prefix=log_prefix)
            except OSError:
                pass
            finally:
                try:
                    pipe.close()
                except OSError:
                    pass

        t_out = threading.Thread(target=_drain, args=(process.stdout, out_chunks), daemon=True)
        t_err = threading.Thread(target=_drain, args=(process.stderr, err_chunks), daemon=True)
        t_out.start()
        t_err.start()
        try:
            process.wait(timeout=timeout)
            t_out.join(timeout=5)
            t_err.join(timeout=5)
            stdout, stderr = "".join(out_chunks), "".join(err_chunks)
            return subprocess.CompletedProcess(command, process.returncode, stdout, stderr), stdout, stderr
        except subprocess.TimeoutExpired:
            _kill_pg(process.pid)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            t_out.join(timeout=2)
            t_err.join(timeout=2)
            return None, "".join(out_chunks), "".join(err_chunks)
    except BaseException:
        _kill_pg(process.pid)
        try:
            process.wait(timeout=2)
        except (subprocess.TimeoutExpired, OSError):
            pass
        raise
    finally:
        with _ACTIVE_LOCK:
            _ACTIVE_PGS.discard(process.pid)


def run(command, timeout, env=None, cwd=None):
    return _run(command, timeout, env=env, cwd=cwd)[0]


def _together(commands, timeout, env=None, cwd=None, log_path=None, log_prefix=""):
    with ThreadPoolExecutor() as pool:
        try:
            return list(pool.map(lambda command: _run(command, timeout, env=env, cwd=cwd, log_path=log_path, log_prefix=log_prefix), commands))
        except BaseException:
            kill_active_pgs()
            raise


def together(commands, timeout, env=None, cwd=None):
    return [result for result, _, _ in _together(commands, timeout, env=env, cwd=cwd)]


def read_score(result, pattern, mode=LEGACY_SCORE_MODE):
    """Read one observation. numeric needs a real, finite number; failure-count may read an absent summary as 0."""
    numeric = mode == "numeric"
    text = ANSI.sub("", result.stdout + result.stderr)
    if numeric and result.returncode:
        reason = _pick_reason_line(result.stdout, result.stderr)
        headline = f"check exited {result.returncode}: {reason}" if reason else f"check exited {result.returncode}"
        raise Fail(f"{headline} (cannot win under --score-mode numeric)\n{failure_excerpt(result)}")
    if pattern:
        raw_lines = [line.rstrip("\r").split("\r")[-1] for line in text.split("\n")]
        lines = [line for line in raw_lines if re.search(pattern, line)]
        if lines:
            found = [group for match in re.finditer(pattern, lines[-1])
                     for group in (match.groups() if match.re.groups else [match.group()]) if group is not None]
            if not found:
                raise Fail(f"--score matched {lines[-1].strip()!r} but captured no value")
            values = [value.replace(",", "") for value in found]
            if not all(NUMBER.fullmatch(value) for value in values):
                raise Fail(f"--score matched {found!r} in {lines[-1].strip()!r}, which is not a number")
            numbers = [float(value) for value in values]
            if numeric:
                bad = [value for value, scored in zip(values, numbers) if not math.isfinite(scored)]
                if bad:
                    raise Fail(f"--score matched {bad[0]!r} in {lines[-1].strip()!r}, which is not a finite number")
            total = sum(numbers)
            return total if math.isfinite(total) else None
        if not result.returncode:
            if numeric:
                raise Fail(
                    f"check exited 0 and printed nothing that matches --score. Under --score-mode numeric a "
                    f"missing measurement is a failed run, not 0. Print the measurement, or use "
                    f"--score-mode failure-count for a count of failures.\n{failure_excerpt(result)}"
                )
            return 0.0
        reason = _pick_reason_line(result.stdout, result.stderr)
        headline = f"check exited {result.returncode} (no --score match): {reason}" if reason else f"check exited {result.returncode} and printed nothing that matches --score"
        raise Fail(f"{headline}\n{failure_excerpt(result)}")
    if result.returncode:
        reason = _pick_reason_line(result.stdout, result.stderr)
        headline = f"check exited {result.returncode}: {reason}" if reason else f"check exited {result.returncode}"
        raise Fail(f"{headline}\n{failure_excerpt(result)}")
    raw_out = ANSI.sub("", result.stdout)
    lines = [
        part
        for line in raw_out.split("\n")
        for part in [line.rstrip("\r").split("\r")[-1].strip()]
        if part
    ]
    if not lines or not NUMBER.fullmatch(lines[-1]):
        raise Fail(f"the last line of check output must be the score\n{failure_excerpt(result)}")
    score = float(lines[-1])
    if not math.isfinite(score):
        raise Fail(f"the last line of check output is not a finite number: {lines[-1]!r}")
    return score


def measure(checks, runs, timeout, output=None, patterns=None, mode=LEGACY_SCORE_MODE, env=None, cwd=None, log_path=None, log_prefix="", early_stop=None, meta_out=None, objectives=None, score_format=None, direction="max", eval_cache=None, tree_fp=None, lock_fp=""):
    patterns = patterns or [None]
    if len(patterns) not in (1, len(checks)):
        raise Fail(f"Give one --score for all checks, or one per check: {len(patterns)} for {len(checks)} checks.")
    patterns = patterns * len(checks) if len(patterns) == 1 else patterns
    use_cache = (
        eval_cache is not None
        and getattr(eval_cache, "enabled", False)
        and bool(tree_fp)
        and runs == 1
        and early_stop is None
    )
    ckey = None
    if use_cache:
        ckey = hc_turbo.EvalCache.make_key(
            kind="check",
            command=checks,
            tree_fp=tree_fp,
            lock_fp=lock_fp,
            extra=f"{mode}|{score_format or ''}|{patterns}|{bool(objectives)}|{direction}",
        )
        hit = eval_cache.get(ckey)
        if hit is not None:
            cached_text = str(hit.get("text") or "")
            if output:
                output.write_text(cached_text)
            if isinstance(meta_out, dict):
                meta_out["samples"] = [float(hit["score"])]
                meta_out["run_outputs"] = [cached_text]
                meta_out["early_stopped"] = False
                meta_out["runs_completed"] = 1
                meta_out["runs_saved"] = 0
                meta_out["from_cache"] = True
                if objectives and isinstance(hit.get("objective_values"), dict):
                    meta_out["objective_samples"] = [hit["objective_values"]]
                    meta_out["objective_values"] = dict(hit["objective_values"])
            return float(hit["score"]), 0.0, 0.0
    scores, seconds, obj_samples, run_outputs = [], [], [], []
    use_early_stop = early_stop is not None and runs >= 3
    total_attempts = runs if use_early_stop else (runs + (runs > 1))
    early_stopped = False
    use_universal = bool(score_format and score_format != "numeric")
    for attempt in range(total_attempts):
        start = time.monotonic()
        outcomes = _together(checks, timeout, env=env, cwd=cwd, log_path=log_path, log_prefix=log_prefix)
        seconds.append(time.monotonic() - start)
        results = [result for result, _, _ in outcomes]
        attempt_chunks = []
        for command, (result, out, err) in zip(checks, outcomes):
            if result is not None:
                attempt_chunks.append(f"$ {command}\n{result.stdout}{result.stderr}")
            else:
                attempt_chunks.append(f"$ {command}\n[timed out after {timeout}s]\n{out}{err}")
        attempt_text = "\n".join(attempt_chunks)
        if output:
            output.write_text(attempt_text)
        if None in results:
            raise Fail(f"check timed out after {timeout}s: {checks[results.index(None)]}")
        if objectives:
            for r in results:
                if r.returncode:
                    raise Fail(f"check failed (exit {r.returncode}): {tail(r.stdout + r.stderr)}")
            combined_out = "\n".join((r.stdout or "") + "\n" + (r.stderr or "") for r in results)
            try:
                vec = hc_pareto.parse_objective_values(combined_out, objectives)
            except ValueError as exc:
                raise Fail(str(exc))
            if not use_early_stop and runs > 1 and attempt == 0:
                seconds.pop()
                continue
            run_outputs.append(attempt_text)
            obj_samples.append(vec)
            scores.append(0.0)
            continue
        values = []
        extra_jsonl_lines = []
        for result, pattern in zip(results, patterns):
            if use_universal and not pattern:
                uni_text = ANSI.sub("", (result.stdout or "") + ("\n" + result.stderr if result.stderr else ""))
                uni = hc_universal.parse_universal_output(uni_text, fmt=score_format, direction=direction)
                if uni is not None:
                    values.append(float(uni["score"]))
                    if uni.get("cases"):
                        extra_jsonl_lines.append(hc_universal.format_jsonl_cases(uni["cases"]))
                    continue
            values.append(read_score(result, pattern, mode))
        if extra_jsonl_lines:
            attempt_text = attempt_text + "\n" + "\n".join(extra_jsonl_lines) + "\n"
            if output:
                output.write_text(attempt_text)
        if any(value is None for value in values):
            raise Fail("the check score is not a finite number")
        score = sum(values)
        if not math.isfinite(score):
            raise Fail(f"the checks add up to {score!r}, which is not a finite number")
        if not use_early_stop and runs > 1 and attempt == 0:
            seconds.pop()
            continue
        run_outputs.append(attempt_text)
        scores.append(score)
        if use_early_stop and len(scores) >= 2 and len(scores) < runs:
            incumbent, d_dir, min_gain_val = early_stop
            if hc_stats.should_early_stop(scores, incumbent, d_dir, min_gain_val):
                early_stopped = True
                break
    med_score = statistics.median(scores)
    final_text = run_outputs[-1] if run_outputs else ""
    if output and run_outputs and not objectives and len(scores) == len(run_outputs) and len(scores) > 1:
        best_idx = min(range(len(scores)), key=lambda i: abs(scores[i] - med_score))
        final_text = run_outputs[best_idx]
        output.write_text(final_text)
    avg_sec = sum(seconds) / len(seconds)
    obj_med = (
        {o["name"]: statistics.median([s[o["name"]] for s in obj_samples]) for o in objectives}
        if (objectives and obj_samples)
        else None
    )
    if use_cache and ckey:
        payload = {"score": float(med_score), "text": final_text}
        if obj_med is not None:
            payload["objective_values"] = obj_med
        eval_cache.put(cache_key=ckey, kind="check", command=checks, tree_fp=tree_fp, payload=payload, duration_seconds=avg_sec)
    if isinstance(meta_out, dict):
        meta_out["samples"] = list(scores)
        meta_out["run_outputs"] = list(run_outputs)
        meta_out["early_stopped"] = early_stopped
        meta_out["runs_completed"] = len(scores)
        meta_out["runs_saved"] = max(0, runs - len(scores)) if early_stopped else 0
        meta_out["from_cache"] = False
        if objectives and obj_samples:
            meta_out["objective_samples"] = list(obj_samples)
            meta_out["objective_values"] = obj_med
    return med_score, max(scores) - min(scores), avg_sec


def switch_trees(trees):
    for path, tree in trees.items():
        git("clean", "-fdq", cwd=path)
        git("read-tree", "-u", "--reset", tree, cwd=path)


def paired(folder, card, cache_env=None, roots=None, last_out=None, log_path=None, meta_out=None):
    if card["best"]["score"] == 0:
        raise Fail("--paired needs a score that is never 0")
    target_roots = list(roots) if roots is not None else checkouts(card)
    trees = {}
    for path in target_roots:
        git("add", "-A", cwd=path)
        trees[str(path)] = git("write-tree", cwd=path)
    pending = folder / "pending-tree"
    pending.write_text(json.dumps(trees) + "\n")
    last_target = Path(last_out) if last_out is not None else (folder / "last.txt")
    base_log = folder / "last-base.txt"
    run_cwd = target_roots[0] if roots is not None and len(target_roots) == 1 else None
    lock_root = target_roots[0] if roots is not None and len(target_roots) == 1 else None
    no_cache_env = {"HILLCLIMB_CACHE_FILE": None, "HILLCLIMB_CACHE_TOKEN": None}
    base, new, seconds, cand_outputs, cand_obj_samples = [], [], [], [], []
    objectives = card.get("objectives")
    pstate = hc_pareto.load_pareto(climbs_dir() / card["name"]) if objectives else None
    try:
        for turn in range(card["runs"] + card["runs"] % 2):
            order = [(trees, new), (dict.fromkeys(trees, "HEAD"), base)]
            for side, scores in order if turn % 2 == 0 else order[::-1]:
                switch_trees(side)
                log_target = last_target if side is trees else base_log
                step_env = cache_env if side is trees else no_cache_env
                turn_meta = {}
                try:
                    score, _, took = measure(
                        card["check"], 1, card["timeout"], log_target, card["score"], score_mode(card),
                        env=step_env, cwd=run_cwd, log_path=log_path, meta_out=turn_meta, objectives=objectives,
                    )
                except Fail:
                    if side is not trees and base_log.exists():
                        shutil.copyfile(base_log, last_target)
                    raise
                if card["lock"] and fingerprint(card["lock"], root=lock_root) != card["fingerprint"]:
                    raise Fail("the check changed a locked file")
                if objectives:
                    vec = turn_meta.get("objective_values") or {}
                    if pstate is None:
                        raise Fail("pareto.json is missing for a multi-objective climb.")
                    score = float(hc_pareto.compute_hypervolume([vec], pstate["reference"], pstate.get("scales") or {}, objectives))
                    if side is trees and vec:
                        cand_obj_samples.append(vec)
                scores.append(score)
                seconds.append(took)
                if side is trees and turn_meta.get("run_outputs"):
                    cand_outputs.extend(turn_meta["run_outputs"])
        switch_trees(trees)
        for path in trees:
            git("reset", "-q", cwd=path)
        pending.unlink(missing_ok=True)
    except BaseException as exc:
        if not isinstance(exc, Fail) or roots is not None:
            if not isinstance(exc, Fail):
                kill_active_pgs()
            try:
                switch_trees(trees)
                for path in trees:
                    git("reset", "-q", cwd=path)
                pending.unlink(missing_ok=True)
            except BaseException:
                pass
        raise
    finally:
        base_log.unlink(missing_ok=True)
    if isinstance(meta_out, dict):
        meta_out["run_outputs"] = cand_outputs
        if objectives and cand_obj_samples:
            meta_out["objective_values"] = {
                o["name"]: statistics.median([s[o["name"]] for s in cand_obj_samples])
                for o in objectives
            }
    new, base = statistics.median(new), statistics.median(base)
    if base == 0 or card["best"]["score"] == 0:
        raise Fail("--paired needs a score that is never 0")
    scaled = card["best"]["score"] if abs(new - base) <= 1e-12 * max(1.0, abs(base)) else (card["best"]["score"] * new / base)
    return scaled, [base, new], sum(seconds) / len(seconds)


def failing_guards(guards, timeout, env=None, cwd=None, log_path=None, cache=None, tree_fp=None, lock_fp=""):
    if not guards:
        return None
    if len(guards) > 1 or (cache is not None and getattr(cache, "enabled", False) and tree_fp):
        res = hc_turbo.run_guards_parallel_fail_fast(
            list(guards),
            timeout=timeout,
            cwd=cwd or os.getcwd(),
            env=env,
            cache=cache,
            tree_fp=tree_fp,
            lock_fp=lock_fp,
        )
        if log_path is not None:
            if res["ok"]:
                extra = f" ({res['cached']} cached)" if res.get("cached") else ""
                _append_run_log(log_path, f"✓ {len(guards)} guard(s) passed in {res['seconds']:.2f}s{extra}", prefix="guard  ")
            else:
                _append_run_log(log_path, f"✗ guard failed: {res['failed_guard']}", prefix="guard  ")
        if not res["ok"]:
            return res["failed_guard"], tail(res.get("output") or "")
        return None
    for command in guards:
        result, out, err = _run(command, timeout, env=env, cwd=cwd, log_path=log_path, log_prefix="guard  ")
        if result is None:
            snippet = tail(out + err)
            return command, f"timed out after {timeout}s" + (f"\n{snippet}" if snippet else "")
        if result.returncode:
            return command, tail(result.stdout + result.stderr)
    return None


def ignored(files, folder):
    if not files:
        return set()
    found = subprocess.run(["git", "check-ignore", "--stdin"], input="\n".join(map(str, files)), cwd=folder,
                           capture_output=True, text=True).stdout
    return set(found.splitlines())


def fingerprint(paths, root=None):
    digest = hashlib.sha256()
    root = Path(root) if root is not None else repo()
    for name in paths:
        target = root / name
        if not target.exists():
            raise Fail(f"Locked path does not exist: {name}")
        if target.is_file():
            # An explicitly locked file is always hashed: a gitignored file passed to --lock
            # (e.g. eval/holdout.json) must not silently drop out of the fingerprint.
            files = [target]
            skip = set()
        else:
            prune = {".git", "__pycache__"}
            check_ignore = ".hill-climb" not in target.parts
            if check_ignore:
                prune.add(".hill-climb")
            # When the locked directory itself is gitignored, honor the explicit lock and hash
            # its files anyway (a locked dir must never fingerprint as empty). For the repo root
            # (--lock .) keep check-ignore filtering so build/cache artifacts are not locked.
            if check_ignore and target != root and ignored([f"{name.rstrip('/')}/"], root):
                check_ignore = False
            files = []
            for dirpath, dirnames, filenames in os.walk(target):
                kept = [d for d in sorted(dirnames) if d not in prune]
                if check_ignore and kept:
                    dir_paths = [f"{os.path.join(dirpath, d)}/" for d in kept]
                    bad_dirs = ignored(dir_paths, target)
                    kept = [d for d, dp in zip(kept, dir_paths) if dp not in bad_dirs]
                dirnames[:] = kept
                for fname in sorted(filenames):
                    candidate = Path(dirpath) / fname
                    if candidate.is_file():
                        files.append(candidate)
            files.sort()
            skip = set() if not check_ignore else ignored(files, target)
        for path in files:
            if str(path) in skip:
                continue
            digest.update(os.path.relpath(path, root).encode())
            digest.update(path.read_bytes())
    return digest.hexdigest()


def threshold(min_gain, score):
    text = str(min_gain)
    percent = text.endswith("%")
    try:
        minimum = float(text[:-1] if percent else text)
    except ValueError:
        raise Fail("--min-gain must be a finite, nonnegative number or percent") from None
    if not math.isfinite(minimum) or minimum < 0:
        raise Fail("--min-gain must be a finite, nonnegative number or percent")
    return abs(score) * (minimum / 100) if percent else minimum


def better(card, new, old):
    gain = threshold(card["min_gain"], old)
    return new > old + gain if card["direction"] == "max" else new < old - gain


def reached(card, score):
    target = card["target"]
    if target is None:
        return False
    return score >= target if card["direction"] == "max" else score <= target


def _has_holdout_target(card):
    return card.get("holdout_target") is not None or bool(card.get("holdout_target_text"))


def _holdout_target_label(card):
    if card.get("holdout_target") is not None:
        return number(card["holdout_target"])
    return str(card.get("holdout_target_text") or "unresolved")


def holdout_reached(card, holdouts, log=None):
    if not _has_holdout_target(card):
        return True
    ht = card.get("holdout_target")
    if ht is None:
        return False
    if not holdouts:
        return False
    # A holdout reading only describes the current HEAD while no step has been kept after it.
    # Once kept steps land post-holdout, the last reading is stale and cannot clear the bar.
    if log is not None and kept_since_holdout(log) > 0:
        return False
    latest = holdouts[-1].get("score")
    if not isinstance(latest, (int, float)):
        return False
    return latest >= ht if card["direction"] == "max" else latest <= ht


def _has_stale_post_relock_holdout(card, log):
    """True when locked check was relocked after the latest blind holdout reading."""
    if not log or not card.get("holdout"):
        return False
    last_h_idx = max((i for i, r in enumerate(log) if r.get("kind") == "holdout"), default=-1)
    if last_h_idx < 0:
        return False
    return any(r.get("kind") == "relock" for r in log[last_h_idx + 1:])


def _post_relock_holdouts(log):
    """Return holdout rows strictly after the latest relock when >=2 distinct-state rows exist, else all holdout rows."""
    if not log:
        return []
    all_ho = [r for r in log if r.get("kind") == "holdout"]
    last_rl = max((i for i, r in enumerate(log) if r.get("kind") == "relock"), default=-1)
    if last_rl < 0:
        return all_ho
    after_ho = [r for r in log[last_rl + 1:] if r.get("kind") == "holdout"]
    if len(after_ho) >= 2:
        v0, v1 = after_ho[0].get("visible"), after_ho[-1].get("visible")
        h0, h1 = after_ho[0].get("score"), after_ho[-1].get("score")
        has_span = (
            (isinstance(v0, (int, float)) and isinstance(v1, (int, float)) and abs(v1 - v0) > 1e-9)
            or (isinstance(h0, (int, float)) and isinstance(h1, (int, float)) and abs(h1 - h0) > 1e-9)
        )
        if has_span:
            return after_ho
    return all_ho


def _verify_all_vault_receipts(card, holdouts, head_sha, since_h):
    """Verify HMAC signature and score consistency for every vaulted holdout row (plus head/fingerprint on latest)."""
    vault_dir = _vault_dir_for(card)
    if vault_dir is None or not holdouts:
        return None
    skip_before = int(card.get("vault_enabled_after_holdouts") or 0)
    last_idx = len(holdouts) - 1
    for idx, h in enumerate(holdouts):
        if idx < skip_before:
            continue
        ok_rec, rec_reason = hc_sandbox.verify_holdout_receipt(
            vault_dir=vault_dir,
            receipt=h.get("receipt"),
            logged_score=h.get("score"),
            expected_fingerprint=card.get("fingerprint") if idx == last_idx else None,
            expected_commit=head_sha if (idx == last_idx and since_h == 0) else None,
        )
        if not ok_rec:
            if idx < last_idx:
                return f"historical holdout #{idx + 1} tampered: {rec_reason}"
            return rec_reason
    return None


def _run_split_stat_test(folder, card, dev_score, val_score, best, last_path, val_raw_text=""):
    """Run configured paired statistical gate on the binding split (supports dev, val, and min)."""
    if not card.get("stat_test"):
        return None
    alpha = float(card.get("alpha", 0.05) or 0.05)
    sel_m = select_mode(card)
    direction = card["direction"]
    prev_dev = card["best"].get("dev_score", best)
    dev_improved = (dev_score > prev_dev + 1e-12) if direction == "max" else (dev_score < prev_dev - 1e-12)
    val_is_binding = (
        val_score is not None
        and ((val_score <= dev_score) if direction == "max" else (val_score >= dev_score))
    )
    use_val_stat = sel_m == "val" or (sel_m == "min" and (val_is_binding or not dev_improved))
    if use_val_stat:
        prev_val_txt = (
            (folder / ".val-scores.txt").read_text(encoding="utf-8", errors="replace")
            if (folder / ".val-scores.txt").is_file()
            else ""
        )
        cand_val_txt = _hashed_val_case_lines(val_raw_text or "")
        stat_res = hc_stats.run_stat_test(card["stat_test"], prev_val_txt, cand_val_txt, direction, alpha=alpha)
        if (
            sel_m == "min"
            and not stat_res.get("sufficient")
            and dev_improved
            and (folder / "best.txt").is_file()
            and Path(last_path).is_file()
        ):
            stat_res = hc_stats.run_stat_test(
                card["stat_test"],
                (folder / "best.txt").read_text(encoding="utf-8", errors="replace"),
                Path(last_path).read_text(encoding="utf-8", errors="replace"),
                direction,
                alpha=alpha,
            )
        return stat_res
    if (folder / "best.txt").is_file() and Path(last_path).is_file():
        return hc_stats.run_stat_test(
            card["stat_test"],
            (folder / "best.txt").read_text(encoding="utf-8", errors="replace"),
            Path(last_path).read_text(encoding="utf-8", errors="replace"),
            direction,
            alpha=alpha,
        )
    return None


def _clean_runtime_state(folder, climb_name=None, main_root=None):
    """Remove per-climb runtime state files and stale lane worktrees on drop or fresh init."""
    for fname in (
        "card.json", "log.jsonl", "cases.jsonl", "archive.json", "pareto.json",
        "attestation.json", "thresholdout-state.json", ".val-scores.txt",
        "last.txt", "best.txt", "last-base.txt", "noise-last.txt",
        "running.json", "running.log", "pending-tree", "candidate-cache.json",
    ):
        (folder / fname).unlink(missing_ok=True)
    for dname in ("lanes", "frontier_outputs"):
        dpath = folder / dname
        if dpath.is_dir():
            shutil.rmtree(dpath, ignore_errors=True)
    if climb_name and main_root is not None:
        wt_parent = climbs_dir() / ".lanes" / climb_name
        if wt_parent.is_dir():
            for child in list(wt_parent.iterdir()):
                if child.is_dir():
                    try:
                        _remove_lane_worktree(main_root, child)
                    except Exception:
                        shutil.rmtree(child, ignore_errors=True)
            shutil.rmtree(wt_parent, ignore_errors=True)
        try:
            refs_raw = git("for-each-ref", "--format=%(refname)", f"refs/hillclimb/{climb_name}/", cwd=main_root)
            for ref in (r.strip() for r in refs_raw.splitlines() if r.strip()):
                subprocess.run(["git", "update-ref", "-d", ref], cwd=main_root, capture_output=True)
        except Exception:
            pass


def bar_fully_reached(card, score, holdouts, log=None):
    has_sel = card.get("target") is not None
    has_ht = _has_holdout_target(card)
    if not has_sel and not has_ht:
        return False
    if _has_stale_post_relock_holdout(card, log):
        return False
    if has_sel and not reached(card, score):
        return False
    if has_ht and not holdout_reached(card, holdouts, log):
        return False
    if card.get("holdout") and log is not None:
        if not holdouts or kept_since_holdout(log) > 0:
            return False
    return True


def bar(text, baseline, direction):
    if text is None:
        return None
    if text.endswith("x"):
        factor = float(text[:-1])
        if factor <= 1:
            raise Fail("A bar like 2x needs a factor above 1.")
        return baseline / factor if direction == "min" else baseline * factor
    return float(text)


def outside(paths, allowed):
    def inside(path, lock):
        norm = lock.rstrip("/")
        if norm == ".":
            return path != ".." and not path.startswith("../")
        return path == norm or path.startswith(norm + "/")
    return [path for path in paths if not any(inside(path, lock) for lock in allowed)]


def number(value):
    return f"{value:.6g}"


def interrupted(folder):
    trees = json.loads((folder / "pending-tree").read_text())
    restore = " && ".join(
        f"{shlex.join(['git', '-C', path, 'read-tree', '-u', '--reset', tree])} && "
        f"{shlex.join(['git', '-C', path, 'reset', '-q'])}"
        for path, tree in trees.items()
    )
    return (f"A paired step was cut off and the tree may hold the old code. Restore the edit with: "
            f"{restore} && {shlex.join(['rm', str(folder / 'pending-tree')])}")


def gaining(steps):
    kept = [row for row in steps if row["result"] == "kept" and row.get("gain", True)]
    if not kept:
        return False
    at = time.mktime(time.strptime(kept[-1]["time"], "%Y-%m-%d %H:%M:%S"))
    return time.time() - at < 3600 and len(steps) - kept[-1]["step"] < PLATEAU


def hours(card):
    return (time.time() - card["started"]) / 3600 if card.get("started") else 0


def changed_files(roots, base_root=None):
    root = Path(base_root) if base_root is not None else repo()
    return sorted({
        os.path.relpath(path / name, root)
        for path in roots
        for name in git("diff", "--name-only", "HEAD", cwd=path).splitlines()
        + git("ls-files", "--others", "--exclude-standard", cwd=path).splitlines()
    })


def too_big(paths, base_root=None):
    root = Path(base_root) if base_root is not None else repo()
    return [path for path in paths if (root / path).is_file() and (root / path).stat().st_size > COMMIT_LIMIT]


def folder_size(folder):
    total = 0
    for dirpath, dirnames, filenames in os.walk(folder):
        rel_parts = Path(dirpath).relative_to(folder).parts
        if ".lanes" in rel_parts:
            dirnames[:] = []
            continue
        dirnames[:] = [d for d in dirnames if d != ".lanes"]
        for fname in filenames:
            path = Path(dirpath) / fname
            try:
                if path.is_file() and not path.is_symlink():
                    total += path.stat().st_size
            except OSError:
                pass
    return total


def dirty(roots):
    return any(git("status", "--porcelain", cwd=path) for path in roots)


def undo(card):
    for path in checkouts(card):
        git("reset", "--hard", "-q", "HEAD", cwd=path)
        git("clean", "-fdq", cwd=path)


def commit(roots, message):
    done = []
    try:
        for path in roots:
            if git("status", "--porcelain", cwd=path):
                head = git("rev-parse", "HEAD", cwd=path)
                git("add", "-A", cwd=path)
                git("commit", "-q", "--no-verify", "-m", message, cwd=path)
                done.append((path, head))
    except Fail:
        for path, head in done:
            git("reset", "--soft", "-q", head, cwd=path)
        raise


def keep_output(folder):
    if (folder / "last.txt").exists():
        shutil.copyfile(folder / "last.txt", folder / "best.txt")


def exclude_state(path=None):
    exclude = Path(git("rev-parse", "--git-path", "info/exclude", cwd=path))
    if not exclude.is_absolute():
        exclude = Path(path or repo()) / exclude
    exclude.parent.mkdir(parents=True, exist_ok=True)
    text = exclude.read_text() if exclude.exists() else ""
    if "/.hill-climb/" not in text.splitlines():
        exclude.write_text(text + ("" if text.endswith("\n") or not text else "\n") + "/.hill-climb/\n")


def hold_lock():
    handle = open(git("rev-parse", "--git-path", "hill-climb.lock"), "a")
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise Fail("Another climb.py command is still running in this checkout. Wait for it to finish. "
                   "A command you interrupted can still be running.")
    return handle


def kits_dir():
    return Path(os.environ.get("HILL_CLIMB_HOME") or Path.home() / ".hill-climb") / "kits"


def repo_key():
    url = git("remote", "get-url", "origin", check=False)
    name = url.rstrip("/").split("/")[-1].split(":")[-1].removesuffix(".git") if url else ""
    return name or repo().name


def save_kit(folder, card):
    root = repo()
    inside = [lock for lock in card["lock"] if not lock.startswith("..")]
    names = git("ls-files", "--", *inside).splitlines() if inside else []
    _runtime_files = {
        "card.json", "log.jsonl", "last.txt", "best.txt", "pending-tree",
        "running.json", "running.log", "attestation.json", "archive.json",
        "pareto.json", "cases.jsonl", "candidate-cache.json",
        "noise-last.txt", "last-base.txt", ".val-scores.txt", "thresholdout-state.json",
        "eval-cache.sqlite", "eval-cache.sqlite-wal", "eval-cache.sqlite-shm",
    }
    _runtime_dirs = {"data", "lanes", "frontier_outputs", "__pycache__"}
    names += [str(path.relative_to(root)) for path in sorted(folder.rglob("*"))
              if path.name not in _runtime_files
              and not path.name.endswith((".tmp", ".pyc"))
              and "__pycache__" not in path.parts
              and not (set(path.relative_to(folder).parts[:1]) & _runtime_dirs)]
    files = [name for name in dict.fromkeys(names) if (root / name).is_file() and (root / name).stat().st_size <= FILE_LIMIT]
    meta = {key: card.get(key) for key in KIT_KEYS}
    meta["repos"] = [{"path": os.path.relpath(extra["path"], root)} for extra in card.get("repos", [])]
    meta.update(
        repo=repo_key(),
        target=card.get("target_text"),
        holdout_target=card.get("holdout_target_text") if card.get("holdout_target_text") is not None else card.get("holdout_target"),
        best=card["best"]["score"],
        files=files,
        saved=time.strftime("%Y-%m-%d %H:%M"),
    )
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        data = json.dumps(meta, indent=2).encode()
        info = tarfile.TarInfo("kit.json")
        info.size, info.mtime = len(data), time.time()
        tar.addfile(info, io.BytesIO(data))
        for name in files:
            tar.add(root / name, arcname=f"files/{name}")
    size = len(buffer.getvalue())
    if size > KIT_LIMIT:
        return f"Kit not saved: {size // 1000} KB is over {KIT_LIMIT // 1000} KB. Keep big data out of the locked paths."
    target = kits_dir() / meta["repo"] / f"{card['name']}.tar.gz"
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(buffer.getvalue())
    except OSError as error:
        return f"Kit not saved: {error}"
    return f"Saved kit {meta['repo']}/{card['name']}: {len(files)} files, {max(1, size // 1000)} KB."


def read_kit(path):
    with tarfile.open(path) as tar:
        meta = json.load(tar.extractfile("kit.json"))
        files = {}
        for member in tar.getmembers():
            if member.name == "kit.json":
                continue
            name = member.name.removeprefix("files/")
            if not member.isfile() or name == member.name or Path(name).is_absolute() or ".." in Path(name).parts:
                raise Fail(f"Kit {path.name} has an unsafe entry: {member.name}")
            files[name] = (tar.extractfile(member).read(), member.mode & 0o777)
    return meta, files


def find_kit(spec):
    if "/" in spec:
        found = [kits_dir() / f"{spec}.tar.gz"]
    else:
        here = kits_dir() / repo_key() / f"{spec}.tar.gz"
        found = [here] if here.is_file() else sorted(kits_dir().glob(f"*/{spec}.tar.gz"))
    found = [path for path in found if path.is_file()]
    if len(found) != 1:
        raise Fail(f"Name one kit as repo/name. Run: climb.py kits" if found else f"No kit named {spec!r}. Run: climb.py kits")
    return found[0]


def init_command(meta):
    words = ["python3", os.path.abspath(__file__), "init", meta["name"], "--goal", meta["goal"]]
    if meta.get("objectives"):
        spec = ",".join(f"{o['name']}:{o['direction']}" for o in meta["objectives"])
        words += ["--objectives", spec]
    else:
        words += ["--direction", meta["direction"]]
    for check in [meta["check"]] if isinstance(meta["check"], str) else meta["check"]:
        words += ["--check", check]
    for guard in meta["guards"]:
        words += ["--guard", guard]
    for extra in meta.get("repos") or []:
        words += ["--repo", extra["path"]]
    for pattern in meta.get("score") or []:
        words += ["--score", pattern]
    words += ["--score-mode", meta.get("score_mode") or LEGACY_SCORE_MODE]
    if meta.get("score_format"):
        words += ["--score-format", str(meta["score_format"])]
    if meta.get("slice_floor") is not None:
        words += ["--slice-floor", str(meta["slice_floor"])]
    for flag, key in (
        ("--target", "target"),
        ("--holdout-target", "holdout_target"),
        ("--probe", "probe"),
        ("--val", "val"),
        ("--holdout", "holdout"),
        ("--holdout-every", "holdout_every"),
        ("--holdout-budget", "holdout_budget"),
        ("--stat-test", "stat_test"),
        ("--max-steps", "max_steps"),
        ("--max-hours", "max_hours"),
    ):
        if meta.get(key) is not None:
            words += [flag, str(meta[key])]
    if meta.get("holdout_vault"):
        words += ["--holdout-vault", str(hc_sandbox.default_vault_dir(repo(), f"{meta['name']}-{uuid.uuid4().hex[:8]}"))]
    if meta.get("stat_test") and meta.get("alpha") is not None:
        words += ["--alpha", str(meta["alpha"])]
    if meta.get("thresholdout"):
        words.append("--thresholdout")
        if meta.get("thresholdout_tol") is not None:
            words += ["--thresholdout-tol", str(meta["thresholdout_tol"])]
        if meta.get("thresholdout_noise") is not None:
            words += ["--thresholdout-noise", str(meta["thresholdout_noise"])]
    if meta.get("select_on") and meta.get("select_on") != "dev":
        words += ["--select-on", str(meta["select_on"])]
    words += ["--after", meta["after"], "--runs", str(meta["runs"]), "--min-gain", str(meta["min_gain"]), "--timeout", str(meta["timeout"])]
    for flag in ("paired", "hard", "holdout_once", "prefer_simpler", "race_early_stop", "auto_min_gain"):
        if meta.get(flag):
            words.append(f"--{flag.replace('_', '-')}")
    for lock in meta["lock"]:
        words += ["--lock", lock]
    return shlex.join(words)


def _cache_env(folder, token):
    use_cassette = os.environ.get("HILLCLIMB_NO_CACHE") != "1"
    return {
        "HILLCLIMB_CACHE_FILE": str(folder / "candidate-cache.json"),
        "HILLCLIMB_CACHE_TOKEN": token,
        **hc_cassette.cassette_env(folder, enabled=use_cassette),
    }


def _set_running(folder, kind, *, phase=None, step=None, idea=None, started_at=None):
    """Write live running.json heartbeat so the UI shows what climb.py is doing in real time."""
    payload = {
        "kind": kind,
        "phase": phase or kind,
        "step": step,
        "idea": (idea or "")[:240] or None,
        "started_at": started_at if started_at is not None else time.time(),
        "pid": os.getpid(),
    }
    try:
        (folder / "running.json").write_text(json.dumps(payload) + "\n")
    except OSError:
        pass
    return payload["started_at"]


def _clear_running(folder):
    try:
        (folder / "running.json").unlink(missing_ok=True)
    except OSError:
        pass


def _hashed_val_case_lines(raw_text):
    """Extract per-case scores from blind val output with one-way hashed IDs so no val case names hit disk."""
    parsed = hc_stats.parse_case_scores(raw_text or "")
    if not parsed:
        return ""
    lines = []
    for key in sorted(parsed.keys()):
        digest = hashlib.sha256(str(key).encode("utf-8")).hexdigest()[:16]
        lines.append(f"h_{digest}={parsed[key]!r}")
    return "\n".join(lines) + "\n"


def measure_val(card, cwd=None, pstate=None, raw_out=None, eval_cache=None, tree_fp=None, lock_fp=""):
    """Run the blind aggregate-only steering validation command (never written to last.txt)."""
    if not card.get("val"):
        return None, 0.0
    use_cache = eval_cache is not None and getattr(eval_cache, "enabled", False) and bool(tree_fp)
    ckey = None
    if use_cache:
        ckey = hc_turbo.EvalCache.make_key(
            kind="val",
            command=card["val"],
            tree_fp=tree_fp,
            lock_fp=lock_fp,
            extra=f"{score_mode(card)}|{card.get('score_format') or ''}|{bool(card.get('objectives'))}",
        )
        hit = eval_cache.get(ckey)
        if hit is not None:
            if isinstance(raw_out, dict) and hit.get("hashed_text"):
                raw_out["text"] = str(hit["hashed_text"])
            return float(hit["score"]), 0.0
    use_val_cassette = os.environ.get("HILLCLIMB_NO_CACHE") != "1"
    val_folder = climbs_dir() / card["name"]
    no_cache = {
        "HILLCLIMB_CACHE_FILE": None,
        "HILLCLIMB_CACHE_TOKEN": None,
        **hc_cassette.cassette_env(val_folder, enabled=use_val_cassette),
    }
    objectives = card.get("objectives")
    val_meta = {}
    if objectives:
        start = time.monotonic()
        outcomes = _together([card["val"]], card["timeout"], env=no_cache, cwd=cwd)
        took = time.monotonic() - start
        result, out, err = outcomes[0]
        if result is None:
            raise Fail(f"val check timed out after {card['timeout']}s: {card['val']}")
        if result.returncode:
            raise Fail(f"val check failed (exit {result.returncode}): {tail((result.stdout or '') + (result.stderr or ''))}")
        combined = (result.stdout or "") + "\n" + (result.stderr or "")
        if isinstance(raw_out, dict):
            raw_out["text"] = combined
        ps = pstate if pstate is not None else hc_pareto.load_pareto(climbs_dir() / card["name"])
        if ps is not None:
            try:
                vec = hc_pareto.parse_objective_values(combined, objectives)
                val_hv = float(hc_pareto.compute_hypervolume([vec], ps["reference"], ps.get("scales") or {}, objectives))
                if use_cache and ckey:
                    eval_cache.put(cache_key=ckey, kind="val", command=card["val"], tree_fp=tree_fp, payload={"score": val_hv}, duration_seconds=took)
                return val_hv, took
            except ValueError:
                pass
        val_score = read_score(result, None, score_mode(card))
        if val_score is None or not math.isfinite(val_score):
            raise Fail("the val check score is not a finite number")
        if use_cache and ckey:
            eval_cache.put(cache_key=ckey, kind="val", command=card["val"], tree_fp=tree_fp, payload={"score": float(val_score)}, duration_seconds=took)
        return val_score, took
    val_score, _, seconds = measure(
        [card["val"]], 1, card["timeout"], None, None, score_mode(card), env=no_cache, cwd=cwd, meta_out=val_meta,
        score_format=card.get("score_format"), direction=card.get("direction") or "max",
    )
    val_txt = val_meta["run_outputs"][-1] if val_meta.get("run_outputs") else ""
    if isinstance(raw_out, dict) and val_txt:
        raw_out["text"] = val_txt
    if use_cache and ckey:
        eval_cache.put(
            cache_key=ckey, kind="val", command=card["val"], tree_fp=tree_fp,
            payload={"score": float(val_score), "hashed_text": _hashed_val_case_lines(val_txt)},
            duration_seconds=seconds,
        )
    return val_score, seconds


def _vault_dir_for(card):
    raw = card.get("holdout_vault")
    if raw:
        return Path(raw).expanduser().resolve()
    if card.get("holdout_budget") is not None:
        return hc_sandbox.default_vault_dir(repo(), card["name"])
    return None


def _vault_budget_status(card):
    """Return (used, budget, remaining) when a vault query budget is configured, else None."""
    budget = card.get("holdout_budget")
    vault_dir = _vault_dir_for(card)
    if vault_dir is None or budget is None:
        return None
    try:
        st = hc_sandbox.load_vault_state(vault_dir)
        used = int(st.get("queries_used", 0))
        return used, int(budget), max(0, int(budget) - used)
    except Exception:
        return 0, int(budget), int(budget)


def _private_holdout_vecs_path(folder, vault_dir):
    if vault_dir is not None:
        return vault_dir / "pareto-holdout-vecs.json"
    return folder / "thresholdout-state.json"


def _load_private_holdout_vecs(folder, vault_dir, fingerprint_val):
    p = _private_holdout_vecs_path(folder, vault_dir)
    if not p.is_file():
        return []
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(data, dict) and data.get("fingerprint") == fingerprint_val and isinstance(data.get("vecs"), list):
            return [v for v in data["vecs"] if isinstance(v, dict)]
    except Exception:
        pass
    return []


def _save_private_holdout_vecs(folder, vault_dir, fingerprint_val, vecs):
    p = _private_holdout_vecs_path(folder, vault_dir)
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        existing = {}
        if p.is_file():
            try:
                loaded = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    existing = loaded
            except Exception:
                existing = {}
        existing["fingerprint"] = fingerprint_val
        existing["vecs"] = vecs
        p.write_text(json.dumps(existing, indent=2) + "\n", encoding="utf-8")
    except OSError:
        pass


def run_holdout(folder, card, reason, charge_budget=True, reuse_verified=False):
    if not card["holdout"]:
        return None
    vault_dir = _vault_dir_for(card)
    receipt = None
    prior_log = rows(folder)
    prior_holdouts = [r for r in prior_log if r.get("kind") == "holdout"]
    last_rl_idx = max((i for i, r in enumerate(prior_log) if r.get("kind") == "relock"), default=-1)
    prior_post_relock_ho = [r for r in (prior_log[last_rl_idx + 1:] if last_rl_idx >= 0 else prior_log) if r.get("kind") == "holdout"]
    commit_sha = card.get("best", {}).get("commit") or git("rev-parse", "HEAD")
    if (
        reuse_verified
        and vault_dir is not None
        and prior_holdouts
        and kept_since_holdout(prior_log) == 0
        and not _has_stale_post_relock_holdout(card, prior_log)
    ):
        last_h = prior_holdouts[-1]
        ok_rec, _ = hc_sandbox.verify_holdout_receipt(
            vault_dir=vault_dir,
            receipt=last_h.get("receipt"),
            logged_score=last_h.get("score"),
            expected_fingerprint=card.get("fingerprint"),
            expected_commit=commit_sha,
        )
        if ok_rec and isinstance(last_h.get("score"), (int, float)):
            return float(last_h["score"])
    use_thresholdout = bool(card.get("thresholdout")) and len(prior_holdouts) > 0
    thresholdout_triggered = None
    objectives = card.get("objectives")
    pstate = hc_pareto.load_pareto(folder) if objectives else None
    holdout_mode = ["scalar"]
    holdout_values = [None]
    holdout_single_hv = [None]
    pareto_selected = bool(card.get("best", {}).get("pareto_selected"))
    if pareto_selected:
        prior_ho_vecs = []
    else:
        prior_ho_vecs = [
            r["values"]
            for r in prior_post_relock_ho
            if isinstance(r.get("values"), dict)
        ]
        if objectives and card.get("thresholdout"):
            priv_vecs = _load_private_holdout_vecs(folder, vault_dir, card.get("fingerprint"))
            if len(priv_vecs) > len(prior_ho_vecs):
                prior_ho_vecs = priv_vecs

    def _parse_out(stdout_text, stderr_text=""):
        if objectives and pstate is not None:
            try:
                vec = hc_pareto.parse_objective_values((stdout_text or "") + "\n" + (stderr_text or ""), objectives)
                holdout_mode[0] = "hypervolume"
                holdout_values[0] = vec
                single = float(hc_pareto.compute_hypervolume([vec], pstate["reference"], pstate.get("scales") or {}, objectives))
                holdout_single_hv[0] = single
                if not pareto_selected and select_mode(card) == "dev" and prior_ho_vecs:
                    return float(hc_pareto.compute_hypervolume(prior_ho_vecs + [vec], pstate["reference"], pstate.get("scales") or {}, objectives))
                return single
            except ValueError:
                pass
        holdout_mode[0] = "scalar"
        return read_score(
            subprocess.CompletedProcess(args=card["holdout"], returncode=0, stdout=stdout_text or "", stderr=stderr_text or ""),
            None,
            score_mode(card),
        )

    if vault_dir is not None:
        try:
            tol = float(card.get("thresholdout_tol") if card.get("thresholdout_tol") is not None else 0.02)
            sigma = float(card.get("thresholdout_noise") if card.get("thresholdout_noise") is not None else 0.01)
            th_fn = (
                (lambda raw_sc, prev_hat: hc_stats.thresholdout_release_stateful(
                    card["best"]["score"], raw_sc, tol=tol, sigma=sigma, noisy_threshold=prev_hat
                ))
                if use_thresholdout
                else None
            )
            extra_locked = list(card.get("lock") or [])
            holdout_subdir = folder / "holdout"
            if holdout_subdir.exists():
                rel_ho = os.path.relpath(holdout_subdir, repo())
                if rel_ho not in extra_locked:
                    extra_locked.append(rel_ho)
            score, receipt, thresholdout_triggered = hc_sandbox.run_sandboxed_holdout(
                repo_root=repo(),
                holdout_cmd=card["holdout"],
                vault_dir=vault_dir,
                budget=card.get("holdout_budget"),
                timeout=card["timeout"],
                commit_sha=commit_sha,
                lock_fingerprint=card.get("fingerprint"),
                parse_score=_parse_out,
                charge_budget=charge_budget,
                thresholdout_fn=th_fn,
                extra_locked_paths=extra_locked,
            )
        except hc_sandbox.SandboxError as err:
            raise Fail(str(err)) from None
    else:
        no_cache = {
            "HILLCLIMB_CACHE_FILE": None,
            "HILLCLIMB_CACHE_TOKEN": None,
            **hc_cassette.cassette_env(folder, enabled=False),
        }
        if objectives and pstate is not None:
            res, out, err = _run(card["holdout"], card["timeout"], env=no_cache)
            if res is None:
                raise Fail(f"holdout timed out after {card['timeout']}s")
            if res.returncode != 0:
                raise Fail(f"holdout failed (exit {res.returncode}; blind output redacted)")
            raw_score = float(_parse_out(res.stdout or "", res.stderr or ""))
        else:
            raw_score, _, _ = measure([card["holdout"]], 1, card["timeout"], None, None, score_mode(card), env=no_cache)
        if use_thresholdout:
            tol = float(card.get("thresholdout_tol") if card.get("thresholdout_tol") is not None else 0.02)
            sigma = float(card.get("thresholdout_noise") if card.get("thresholdout_noise") is not None else 0.01)
            th_path = folder / "thresholdout-state.json"
            prev_hat = None
            th_state = {}
            if th_path.is_file():
                try:
                    th_state = json.loads(th_path.read_text(encoding="utf-8"))
                    if isinstance(th_state.get("noisy_threshold"), (int, float)):
                        prev_hat = float(th_state["noisy_threshold"])
                except Exception:
                    th_state = {}
            score, thresholdout_triggered, next_hat = hc_stats.thresholdout_release_stateful(
                card["best"]["score"], raw_score, tol=tol, sigma=sigma, noisy_threshold=prev_hat
            )
            try:
                th_state["noisy_threshold"] = next_hat
                th_state["above_count"] = int(th_state.get("above_count", 0)) + (1 if thresholdout_triggered else 0)
                th_path.write_text(json.dumps(th_state, indent=2) + "\n", encoding="utf-8")
            except OSError:
                pass
        else:
            score = raw_score
    entry = {"kind": "holdout", "score": score, "visible": card["best"]["score"], "why": reason}
    if objectives:
        entry["holdout_mode"] = holdout_mode[0]
        if holdout_values[0] is not None and card.get("thresholdout"):
            next_priv = ([holdout_values[0]] if pareto_selected else (prior_ho_vecs + [holdout_values[0]]))
            _save_private_holdout_vecs(folder, vault_dir, card.get("fingerprint"), next_priv)
        if not use_thresholdout:
            if holdout_values[0] is not None:
                entry["values"] = holdout_values[0]
            if holdout_single_hv[0] is not None:
                entry["single_point_hv"] = holdout_single_hv[0]
    if receipt is not None:
        entry["receipt"] = receipt
    if thresholdout_triggered is not None:
        entry["thresholdout_triggered"] = thresholdout_triggered
    if isinstance(card["best"].get("dev_score"), (int, float)):
        entry["dev_score"] = card["best"]["dev_score"]
    if isinstance(card["best"].get("val_score"), (int, float)):
        entry["val_score"] = card["best"]["val_score"]
    append(folder, entry)
    if card.get("holdout_target") is None and card.get("holdout_target_text"):
        card["holdout_target"] = bar(card["holdout_target_text"], score, card["direction"])
        save(folder, card)
    return score


def cmd_init(args):
    if args.runs < 1:
        raise Fail("--runs must be at least 1")
    objectives = None
    if getattr(args, "objectives", None):
        try:
            objectives = hc_pareto.parse_objectives_spec(args.objectives)
        except ValueError as exc:
            raise Fail(str(exc))
        if args.direction == "min":
            raise Fail("--objectives always maximizes Pareto hypervolume; omit --direction or use --direction max.")
        if getattr(args, "stat_test", None):
            raise Fail("--objectives cannot be combined with single-scalar --stat-test.")
        args.direction = "max"
    elif not args.direction:
        raise Fail("--direction (max or min) is required unless --objectives is specified.")
    sel_mode = getattr(args, "select_on", None) or "dev"
    if sel_mode not in SELECT_MODES:
        raise Fail(f"--select-on must be one of: {', '.join(SELECT_MODES)}")
    if sel_mode != "dev" and not getattr(args, "val", None):
        raise Fail(f"--select-on {sel_mode} requires --val <cmd>")
    if args.paired and sel_mode != "dev":
        raise Fail("--paired is only supported with --select-on dev")
    if getattr(args, "holdout_budget", None) is not None:
        if args.holdout_budget < 1:
            raise Fail("--holdout-budget must be a positive integer >= 1")
        if not args.holdout:
            raise Fail("--holdout-budget requires --holdout")
    if getattr(args, "holdout_vault", None) and not args.holdout:
        raise Fail("--holdout-vault requires --holdout")
    if getattr(args, "thresholdout", False) and not args.holdout:
        raise Fail("--thresholdout requires --holdout")
    raw_alpha = getattr(args, "alpha", None)
    eff_alpha = 0.05 if raw_alpha is None else float(raw_alpha)
    if not (math.isfinite(eff_alpha) and 0.0 < eff_alpha < 1.0):
        raise Fail(f"--alpha must be a finite number strictly between 0 and 1 (got {raw_alpha!r})")
    raw_th_tol = getattr(args, "thresholdout_tol", None)
    eff_th_tol = 0.02 if raw_th_tol is None else float(raw_th_tol)
    if not (math.isfinite(eff_th_tol) and eff_th_tol >= 0.0):
        raise Fail(f"--thresholdout-tol must be a finite number >= 0 (got {raw_th_tol!r})")
    raw_th_noise = getattr(args, "thresholdout_noise", None)
    eff_th_noise = 0.01 if raw_th_noise is None else float(raw_th_noise)
    if not (math.isfinite(eff_th_noise) and eff_th_noise >= 0.0):
        raise Fail(f"--thresholdout-noise must be a finite number >= 0 (got {raw_th_noise!r})")
    if args.holdout_every is not None:
        if args.holdout_every < 1:
            raise Fail("--holdout-every must be at least 1")
        if not args.holdout:
            raise Fail("--holdout-every requires --holdout")
        if args.holdout_once:
            raise Fail("--holdout-every cannot be combined with --holdout-once")
    holdout_target_text = getattr(args, "holdout_target", None)
    holdout_target = None
    if holdout_target_text is not None:
        if not args.holdout:
            raise Fail("--holdout-target requires --holdout")
        if holdout_target_text.endswith("x"):
            if args.holdout_once:
                raise Fail("A relative --holdout-target like 2x requires a holdout baseline (cannot combine with --holdout-once); pass an absolute number.")
            bar(holdout_target_text, 1.0, args.direction)  # validate factor > 1
        else:
            holdout_target = bar(holdout_target_text, 1.0, args.direction)
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,40}", args.name):
        raise Fail("Use a short lowercase name with dashes, like build-speed.")
    if getattr(args, "slice_floor", None) is not None:
        sf = float(args.slice_floor)
        if not math.isfinite(sf) or sf < 0.0 or sf > 1.0:
            raise Fail(f"--slice-floor must be between 0.0 and 1.0, got {args.slice_floor!r}.")
    folder = climbs_dir() / args.name
    if (folder / "card.json").exists():
        raise Fail(f"Climb {args.name!r} already exists. Resume it with: climb.py status {args.name}")
    exclude_state()
    threshold(args.min_gain, 1)
    mode = args.score_mode or "numeric"
    lock = [os.path.relpath(os.path.abspath(path), repo()) for path in args.lock or []]
    roots = [repo()]
    for path in args.repo or []:
        top = Path(git("rev-parse", "--show-toplevel", cwd=path))
        if top in roots:
            raise Fail(f"--repo {path} is already part of this climb.")
        roots.append(top)
    if not args.here:
        for path in roots:
            probe = subprocess.run(
                ["git", "show-ref", "--verify", "--quiet", f"refs/heads/climb/{args.name}"],
                cwd=path,
            )
            if probe.returncode == 0:
                raise Fail(f"Branch 'climb/{args.name}' already exists in {path}. Pick another name or delete the old branch.")
    changed = changed_files(roots)
    stray = outside(changed, lock)
    if stray:
        raise Fail(
            "Commit or set aside changes outside the locked check files first: "
            + ", ".join(stray[:5])
        )
    folder.mkdir(parents=True, exist_ok=True)
    _clean_runtime_state(folder, args.name, repo())
    cache_path = folder / "candidate-cache.json"
    cache_env = _cache_env(folder, uuid.uuid4().hex)
    val_cmd = getattr(args, "val", None)
    val_score = None
    val_seconds = 0.0
    run_log = folder / "running.log"
    _reset_run_log(run_log)
    init_idea = f"Baseline: {args.goal[:180]}"
    init_started = _set_running(folder, "init", phase="check", idea=init_idea)
    _append_run_log(run_log, f"▸ init {args.name}: scoring dev baseline check...")
    init_meta = {}
    init_val_raw = {}
    init_serial = bool(getattr(args, "serial_splits", False))
    run_init_parallel = bool(val_cmd) and not objectives and _splits_parallel({"serial_splits": init_serial})
    init_split_t0 = time.monotonic()
    try:
        if run_init_parallel:
            _set_running(folder, "init", phase="check+val", idea=init_idea, started_at=init_started)
            _append_run_log(run_log, f"▸ init {args.name}: scoring dev + blind val baselines in parallel...")
            init_val_card = {"name": args.name, "val": val_cmd, "timeout": args.timeout, "score_mode": mode, "objectives": None}
            with ThreadPoolExecutor(max_workers=2) as split_pool:
                dev_fut = split_pool.submit(
                    measure,
                    args.check, args.runs, args.timeout, folder / "best.txt", args.score, mode,
                    env=cache_env, log_path=run_log, meta_out=init_meta, objectives=None,
                    score_format=getattr(args, "score_format", None), direction=args.direction,
                )
                val_fut = split_pool.submit(measure_val, init_val_card, raw_out=init_val_raw)
                dev_score, spread, dev_seconds = dev_fut.result()
                val_score, val_seconds = val_fut.result()
            init_pareto_state = None
            _append_run_log(run_log, f"✓ dev baseline={dev_score} ({dev_seconds:.1f}s)")
            _append_run_log(run_log, f"✓ blind val baseline={val_score} ({val_seconds:.1f}s)")
        else:
            dev_score, spread, dev_seconds = measure(
                args.check, args.runs, args.timeout, folder / "best.txt", args.score, mode,
                env=cache_env, log_path=run_log, meta_out=init_meta, objectives=objectives,
                score_format=getattr(args, "score_format", None), direction=args.direction,
            )
            init_pareto_state = None
            if objectives:
                base_vals = init_meta.get("objective_values") or {}
                init_pareto_state = hc_pareto.init_pareto_state(
                    objectives, base_vals, commit="", tree="", idea=f"baseline: {args.goal[:80]}",
                )
                dev_score = float(init_pareto_state["hypervolume"])
                obj_samps = init_meta.get("objective_samples") or []
                if len(obj_samps) >= 2:
                    hv_samps = [
                        float(hc_pareto.compute_hypervolume([s], init_pareto_state["reference"], init_pareto_state.get("scales") or {}, objectives))
                        for s in obj_samps
                    ]
                    init_meta["samples"] = hv_samps
                    spread = max(hv_samps) - min(hv_samps)
            _append_run_log(run_log, f"✓ dev baseline={dev_score} ({dev_seconds:.1f}s)")
            if val_cmd:
                _set_running(folder, "init", phase="val", idea=init_idea, started_at=init_started)
                _append_run_log(run_log, "● blind val split running (aggregate-only; per-case stdout suppressed)...")
                init_val_card = {"name": args.name, "val": val_cmd, "timeout": args.timeout, "score_mode": mode, "objectives": objectives}
                val_score, val_seconds = measure_val(init_val_card, pstate=init_pareto_state, raw_out=init_val_raw)
                _append_run_log(run_log, f"✓ blind val baseline={val_score} ({val_seconds:.1f}s)")
        score = select_score({"direction": args.direction, "select_on": sel_mode}, dev_score, val_score)
        seconds = (time.monotonic() - init_split_t0) if run_init_parallel else (dev_seconds + val_seconds)
        if args.paired and score == 0:
            raise Fail("--paired needs a score that is never 0")
        slow_small_n_sec = float(os.environ.get("HILLCLIMB_SMALL_N_SLOW_SECONDS", "20") or "20")
        if int(args.runs or 1) <= 1 and dev_seconds >= slow_small_n_sec and not getattr(args, "allow_small_noisy", False):
            best_init_path = folder / "best.txt"
            if best_init_path.is_file():
                n_parsed = len(hc_diagnose.parse_case_outcomes(best_init_path.read_text(errors="replace")))
                if 1 <= n_parsed < SMALL_N_LIMIT:
                    pts_each = round(100.0 / n_parsed, 1)
                    raise Fail(
                        f"REFUSED (small-N slow check: N={n_parsed}, {dev_seconds:.1f}s): each case is ~{pts_each} pts — "
                        "greedy auto-reverting hill climbing chases noise on small slow live-network evals. "
                        "Freeze >=30 offline cases, run this check as a plain benchmark script without climb.py, "
                        "or pass --allow-small-noisy if you accept the risk."
                    )
        target = bar(args.target, score, args.direction)
        if args.guard:
            _set_running(folder, "init", phase="guards", idea=init_idea, started_at=init_started)
            _append_run_log(run_log, f"▸ running {len(args.guard)} pre-climb regression guard(s)...")
        failed = failing_guards(args.guard or [], args.timeout, env=cache_env, log_path=run_log)
        if failed:
            _append_run_log(run_log, f"✗ guard failed: {failed[0]}")
            raise Fail(f"A guard already fails before the climb starts: {failed[0]}\n{failed[1]}")
        _append_run_log(run_log, f"✓ baseline ready: score={score} ({seconds:.1f}s)")
    finally:
        _clear_running(folder)
        cache_path.unlink(missing_ok=True)
    changed = changed_files(roots)
    big = too_big(changed)
    if big:
        raise Fail(f"A file is over {COMMIT_LIMIT // 1_000_000} MB and would be committed: {big[0]}. "
                   f"Move big data under .hill-climb/{args.name}/data/.")
    locked = fingerprint(lock) if lock else None
    bases = [git("branch", "--show-current", cwd=path) for path in roots]
    if not args.here:
        for path in roots:
            git("switch", "-q", "-c", f"climb/{args.name}", cwd=path)
    commit(roots, f"climb({args.name}): add the check")
    base = bases[0]
    eff_min_gain = args.min_gain
    if getattr(args, "auto_min_gain", False) and args.runs > 1 and init_meta.get("samples"):
        existing_gain = threshold(args.min_gain, score)
        calibrated = hc_stats.auto_min_gain_from_samples(init_meta["samples"], existing=existing_gain)
        if calibrated > existing_gain + 1e-12:
            eff_min_gain = str(calibrated)
    card = {
        "name": args.name,
        "goal": args.goal,
        "check": args.check,
        "probe": args.probe,
        "probe_target": getattr(args, "probe_target", None),
        "val": val_cmd,
        "select_on": sel_mode,
        "serial_splits": bool(getattr(args, "serial_splits", False)),
        "score": args.score or [],
        "score_mode": mode,
        "score_format": getattr(args, "score_format", None),
        "slice_floor": getattr(args, "slice_floor", None),
        "direction": args.direction,
        "objectives": objectives,
        "guards": args.guard or [],
        "target": target,
        "target_text": args.target,
        "holdout_target": holdout_target,
        "holdout_target_text": holdout_target_text,
        "after": args.after,
        "runs": args.runs,
        "min_gain": eff_min_gain,
        "auto_min_gain": bool(getattr(args, "auto_min_gain", False)),
        "stat_test": getattr(args, "stat_test", None),
        "alpha": eff_alpha,
        "race_early_stop": bool(getattr(args, "race_early_stop", False)),
        "thresholdout": bool(getattr(args, "thresholdout", False)),
        "thresholdout_tol": eff_th_tol,
        "thresholdout_noise": eff_th_noise,
        "prefer_simpler": bool(getattr(args, "prefer_simpler", False)),
        "timeout": args.timeout,
        "holdout": args.holdout,
        "holdout_once": bool(args.holdout_once),
        "holdout_every": args.holdout_every,
        "holdout_vault": (
            str(Path(args.holdout_vault).expanduser().resolve())
            if getattr(args, "holdout_vault", None)
            else (
                str(hc_sandbox.default_vault_dir(repo(), f"{args.name}-{uuid.uuid4().hex[:8]}"))
                if getattr(args, "holdout_budget", None) is not None
                and (hc_sandbox.default_vault_dir(repo(), args.name) / "state.json").is_file()
                and int(hc_sandbox.load_vault_state(hc_sandbox.default_vault_dir(repo(), args.name)).get("queries_used", 0)) > 0
                else None
            )
        ),
        "holdout_budget": getattr(args, "holdout_budget", None),
        "lock": lock,
        "fingerprint": locked,
        "max_steps": args.max_steps,
        "paired": args.paired,
        "max_hours": args.max_hours,
        "hard": args.hard,
        "started": time.time(),
        "base": base,
        "branch": git("branch", "--show-current"),
        "start_commit": git("rev-parse", "HEAD"),
        "repos": [{"path": str(path), "base": bases[index + 1], "branch": git("branch", "--show-current", cwd=path),
                   "start_commit": git("rev-parse", "HEAD", cwd=path)} for index, path in enumerate(roots[1:])],
    }
    for path in roots[1:]:
        exclude_state(path)
        (path / ".hill-climb").mkdir(exist_ok=True)
        (path / ".hill-climb" / "home").write_text(f"{repo()}\n")
    card["baseline"] = score
    best_obj = {"score": score, "commit": card["start_commit"], "step": 0}
    if val_score is not None:
        card["dev_baseline"] = dev_score
        card["val_baseline"] = val_score
        best_obj["dev_score"] = dev_score
        best_obj["val_score"] = val_score
    card["best"] = best_obj
    if init_pareto_state is not None:
        head_commit = card["start_commit"]
        head_tree = git("rev-parse", "HEAD^{tree}")
        init_pareto_state["frontier"][0]["commit"] = head_commit
        init_pareto_state["frontier"][0]["tree"] = head_tree
        git("update-ref", f"refs/hillclimb/{args.name}/pareto/step-0", head_commit)
        hc_pareto.save_pareto(folder, init_pareto_state)
        card["best"]["values"] = init_pareto_state["frontier"][0]["values"]
        if (folder / "best.txt").is_file():
            f_dir = folder / "frontier_outputs"
            f_dir.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(folder / "best.txt", f_dir / "step-0.txt")
    if init_val_raw.get("text"):
        hashed_val = _hashed_val_case_lines(init_val_raw["text"])
        if hashed_val:
            (folder / ".val-scores.txt").write_text(hashed_val, encoding="utf-8")
    save(folder, card)
    notes_path = folder / "notes.md"
    if not notes_path.exists():
        notes_path.write_text(
            f"# {args.name} notes\n\nGoal: {args.goal}\n\n"
            "## Remaining Misses (Pareto)\n"
            "| Failure bucket | Count | Max gain | Status |\n"
            "| --- | --- | --- | --- |\n"
            "| (profile misses before step 1) | - | - | untouched |\n\n"
            "## What Worked (Kept)\n"
            "- (none yet)\n\n"
            "## Dead Ends (Do Not Retry Unchanged)\n"
            "- (none yet)\n\n"
            "## Next Highest-Leverage Bucket\n"
            "- (fill after profiling baseline)\n"
        )
    base_row = {"kind": "baseline", "score": score, "spread": spread, "seconds": round(seconds, 2)}
    if val_score is not None:
        base_row["dev_score"] = dev_score
        base_row["val_score"] = val_score
    append(folder, base_row)
    try:
        hc_telemetry.record_run_outputs(
            folder, init_meta.get("run_outputs") or [], step=0, commit=card["start_commit"],
            direction=card["direction"],
        )
    except Exception:
        pass
    try:
        base_out = (folder / "best.txt").read_text(encoding="utf-8", errors="replace") if (folder / "best.txt").is_file() else ""
        hc_archive.record_archive_candidate(
            folder, roots[0], card, score=score, step=0, idea=f"baseline: {args.goal[:80]}", output_text=base_out, from_head=True,
        )
    except Exception:
        pass
    holdout = None
    holdout_error = None
    if card["holdout"] and not card["holdout_once"]:
        try:
            holdout = run_holdout(folder, card, "baseline")
        except Fail as error:
            holdout_error = str(error).splitlines()[0]
    if holdout_target_text is not None and holdout_target is None and holdout is not None:
        card["holdout_target"] = bar(holdout_target_text, holdout, args.direction)
        holdout_target = card["holdout_target"]
        save(folder, card)
    also = f" in {len(roots)} repos" if len(roots) > 1 else ""
    print(f"Climb {args.name} started on {card['branch']}{also}. Check output: {folder / 'best.txt'}")
    print(save_kit(folder, card))
    print(f"Baseline {number(score)} ({args.direction}){_split_tag(card, dev_score, val_score)}, check takes {seconds:.1f}s.")
    if holdout is not None:
        vb = _vault_budget_status(card)
        vb_note = f" (vault budget: {vb[2]}/{vb[1]} remaining)" if vb is not None else ""
        print(f"Holdout baseline {number(holdout)}.{vb_note}")
    elif holdout_error is not None:
        print(f"Warning: holdout baseline failed ({holdout_error}). Dev baseline is saved.")
        print(f"Do not inspect holdout files; record the blind baseline first with: climb.py holdout {args.name} --why baseline")
    step_seconds = seconds * (2 * (args.runs + args.runs % 2) if args.paired else args.runs + (args.runs > 1))
    if step_seconds > SLOW_STEP:
        print(
            f"Warning: each step will take about {step_seconds / 60:.0f} min to score. Aim for under "
            f"{SLOW_STEP // 60} min: count the work instead of timing it, or score a sample, and move "
            f"the slow measure to --holdout. See 'Fast checks' in references/checks.md."
        )
    if args.runs > 1 and spread > threshold(eff_min_gain, score):
        percent = 100 * spread / abs(score) if score else 0
        print(
            f"Warning: the score moved {number(spread)} ({percent:.1f}%) between runs with no code change. "
            f"Set --min-gain above that, or a lucky run will count as a win. A percent like "
            f"--min-gain {max(1, round(percent * 1.5))}% keeps working as the score shrinks. "
            f"If the machine's load changes the score, add --paired."
        )
    if not args.guard:
        crash = mode == "failure-count" and args.score and args.direction == "min"
        risk = ("A crash that stops the tests can print fewer failures and win." if crash
                else "A kept step can break anything the check does not measure.")
        print(f"Warning: no guard. {risk} Add --guard with the tests that pass today, or a build or typecheck.")
    if target is not None:
        ht_note = f" + holdout bar {number(holdout_target)}" if holdout_target is not None else ""
        print(f"Bar {number(target)}{ht_note}, then {args.after}.")
    elif holdout_target is not None:
        print(f"Holdout bar {number(holdout_target)}, then {args.after}.")
    holdouts_init = [r for r in rows(folder) if r["kind"] == "holdout"]
    if bar_fully_reached(card, score, holdouts_init):
        print("Warning: the baseline already meets the bar. Pick a harder bar.")


def cmd_try(args):
    folder = resolve(args.name)
    card = load(folder)
    roots = checkouts(card)
    for path, branch in zip(roots, [card["branch"], *(extra["branch"] for extra in card.get("repos", []))]):
        if git("branch", "--show-current", cwd=path) != branch:
            raise Fail(f"Switch {path} to {branch} first.")
    log_before = rows(folder)
    steps = [row for row in log_before if row["kind"] == "step"]
    over = []
    if card["max_steps"] and len(steps) >= card["max_steps"]:
        over.append(f"{len(steps)} of {card['max_steps']} steps")
    if card.get("max_hours") and hours(card) >= card["max_hours"]:
        over.append(f"{hours(card):.1f} of {number(card['max_hours'])} hours")
    if over and (card.get("hard") or not gaining(steps)):
        why = "" if card.get("hard") else f" and no gain in the last hour or {PLATEAU} steps"
        raise Fail(f"Budget used: {' and '.join(over)}{why}. {MORE}")
    if over:
        print(f"Past the limit ({' and '.join(over)}), but still gaining, so the climb goes on.")
    if (folder / "pending-tree").exists():
        raise Fail(interrupted(folder))
    if card["lock"] and fingerprint(card["lock"]) != card["fingerprint"]:
        raise Fail(
            "Locked files changed. Undo those edits, or if the check itself is wrong, "
            "run: climb.py relock --why '<reason>'"
        )
    if not dirty(roots):
        raise Fail("No change to try. Edit the code first.")
    if bool(getattr(args, "accept_drop", False)) and not args.fix:
        raise Fail("--accept-drop requires --fix (reserved for human-approved anti-exploit / correctness fixes).")
    files_changed, diff_lines = diff_stats(roots)
    _check_try_circuit_breakers(folder, card, log_before, steps, diff_lines, args)
    step = len(steps) + 1
    best = card["best"]["score"]
    row = {"kind": "step", "step": step, "idea": args.idea}
    if files_changed:
        row["files"] = files_changed
    if diff_lines > 0:
        row["diff_lines"] = diff_lines
    cache_path = folder / "candidate-cache.json"
    cache_env = {
        **_cache_env(folder, uuid.uuid4().hex),
        **hc_turbo.extract_priority_case_env(folder, card["direction"]),
    }
    eval_cache = hc_turbo.EvalCache(
        folder,
        enabled=not (
            getattr(args, "no_cache", False)
            or os.environ.get("HILLCLIMB_NO_CACHE") == "1"
            or card.get("paired")
            or card["runs"] > 1
        ),
    )
    tree_fp = hc_turbo.compute_working_tree_fingerprint(roots) if eval_cache.enabled else None
    lock_fp_str = str(card.get("fingerprint") or "")
    timed_prior = [r["seconds"] for r in log_before if isinstance(r.get("seconds"), (int, float))]
    avg_check_sec = (sum(timed_prior) / len(timed_prior)) if timed_prior else 0.0
    run_guards_first = bool(card["guards"]) and not getattr(args, "no_guards_first", False) and (
        getattr(args, "guards_first", False) or avg_check_sec >= 60.0
    )
    probe_cmd = getattr(args, "probe", None) or (None if getattr(args, "no_probe", False) else card.get("probe"))
    guards_passed_pre = False
    run_log = folder / "running.log"
    _reset_run_log(run_log, f"▸ step {step} started: {(args.idea or '')[:140]}")
    started_at = _set_running(folder, "try", phase="guards" if run_guards_first else ("probe" if probe_cmd else "check"), step=step, idea=args.idea)
    try:
        if run_guards_first:
            _append_run_log(run_log, "● running pre-check guards...")
            failed = failing_guards(
                card["guards"], card["timeout"], env=cache_env, log_path=run_log,
                cache=eval_cache, tree_fp=tree_fp, lock_fp=lock_fp_str,
            )
            if failed:
                _append_run_log(run_log, f"✗ pre-check guard failed: {failed[0]}")
                undo(card)
                logged = append(folder, {**row, "result": "undone", "why": f"guard failed (pre-check): {failed[0]}"})
                print(
                    f"step {step} undone  (pre-check guard failed: {failed[0]})\n"
                    f"{failed[1]}\nUndone before running slow check."
                )
                for warning in stall_and_notes_warnings(folder, card, steps + [logged]):
                    print(warning)
                return
            _append_run_log(run_log, "✓ pre-check guards passed")
            guards_passed_pre = True
        if probe_cmd:
            _set_running(folder, "try", phase="probe", step=step, idea=args.idea, started_at=started_at)
            _append_run_log(run_log, f"● running fast slice probe: {probe_cmd[:120]}")
            probe_t0 = time.monotonic()
            probe_res, probe_out, probe_err = _run(probe_cmd, card["timeout"], env=cache_env, log_path=run_log, log_prefix="probe  ")
            probe_sec = time.monotonic() - probe_t0
            probe_target_err = _probe_target_failed(card, probe_res) if (probe_res is not None and probe_res.returncode == 0) else None
            if probe_res is None or probe_res.returncode or probe_target_err:
                _append_run_log(run_log, f"✗ pre-check probe failed{f': {probe_target_err}' if probe_target_err else ''}")
                undo(card)
                detail = (
                    f"timed out after {card['timeout']}s\n{tail(probe_out + probe_err)}"
                    if probe_res is None
                    else (probe_target_err if probe_target_err else failure_excerpt(probe_res))
                )
                logged = append(folder, {**row, "result": "undone", "why": f"probe failed (pre-check): {probe_target_err or probe_cmd}"})
                print(
                    f"step {step} undone  (pre-check probe failed: {probe_target_err or probe_cmd})\n"
                    f"{detail}\nUndone before running full check."
                )
                for warning in stall_and_notes_warnings(folder, card, steps + [logged]):
                    print(warning)
                return
            _append_run_log(run_log, f"✓ fast slice probe passed ({probe_sec:.1f}s)")
            if probe_sec >= 20.0:
                print(
                    f"Slow probe warning: --probe took {probe_sec:.0f}s (target <15s and must exit non-zero on regression). "
                    f"Shrink or clear it via `climb.py budget {card['name']} --probe ''` so it doesn't tax every step."
                )
        val_score = None
        val_skipped = None
        measure_meta = {}
        objectives = card.get("objectives")
        pareto_eval = None
        val_seconds = 0.0
        val_raw = {}
        run_splits_parallel = bool(card.get("val")) and not card.get("paired") and _splits_parallel(card)
        split_t0 = time.monotonic()
        try:
            if run_splits_parallel:
                _set_running(folder, "try", phase="check+val", step=step, idea=args.idea, started_at=started_at)
                _append_run_log(run_log, "● dev check + blind val split running in parallel...")
                es_incumbent = card["best"].get("dev_score", best)
                es_cfg = (
                    (es_incumbent, card["direction"], threshold(card["min_gain"], es_incumbent))
                    if card.get("race_early_stop") and card["runs"] >= 3 and not args.fix and not objectives
                    else None
                )
                pstate_for_val = hc_pareto.load_pareto(folder) if objectives else None
                with ThreadPoolExecutor(max_workers=2) as split_pool:
                    dev_fut = split_pool.submit(
                        measure,
                        card["check"], card["runs"], card["timeout"], folder / "last.txt",
                        card["score"], score_mode(card), env=cache_env, log_path=run_log, log_prefix="dev    ",
                        early_stop=es_cfg, meta_out=measure_meta, objectives=objectives,
                        score_format=card.get("score_format"), direction=card["direction"],
                        eval_cache=eval_cache, tree_fp=tree_fp, lock_fp=lock_fp_str,
                    )
                    val_fut = split_pool.submit(
                        measure_val,
                        card, pstate=pstate_for_val, raw_out=val_raw,
                        eval_cache=eval_cache, tree_fp=tree_fp, lock_fp=lock_fp_str,
                    )
                    dev_score, _, dev_seconds = dev_fut.result()
                    val_score, val_seconds = val_fut.result()
            elif card.get("paired"):
                _set_running(folder, "try", phase="check", step=step, idea=args.idea, started_at=started_at)
                _append_run_log(run_log, "● dev check running...")
                dev_score, row["pair"], dev_seconds = paired(folder, card, cache_env=cache_env, meta_out=measure_meta)
            else:
                _set_running(folder, "try", phase="check", step=step, idea=args.idea, started_at=started_at)
                _append_run_log(run_log, "● dev check running...")
                es_incumbent = card["best"].get("dev_score", best)
                es_cfg = (
                    (es_incumbent, card["direction"], threshold(card["min_gain"], es_incumbent))
                    if card.get("race_early_stop") and card["runs"] >= 3 and not args.fix and not objectives
                    else None
                )
                dev_score, _, dev_seconds = measure(
                    card["check"], card["runs"], card["timeout"], folder / "last.txt",
                    card["score"], score_mode(card), env=cache_env, log_path=run_log, log_prefix="dev    ",
                    early_stop=es_cfg, meta_out=measure_meta, objectives=objectives,
                    score_format=card.get("score_format"), direction=card["direction"],
                    eval_cache=eval_cache, tree_fp=tree_fp, lock_fp=lock_fp_str,
                )
            if measure_meta.get("from_cache"):
                row["from_cache"] = True
            if objectives:
                cand_vals = measure_meta.get("objective_values") or {}
                pstate = hc_pareto.load_pareto(folder)
                if pstate is None:
                    raise Fail("pareto.json is missing for a multi-objective climb.")
                pareto_eval = hc_pareto.evaluate_candidate(pstate, cand_vals, step, args.idea)
                cand_single_hv = float(hc_pareto.compute_hypervolume([cand_vals], pstate["reference"], pstate.get("scales") or {}, objectives))
                if select_mode(card) != "dev":
                    if not card["paired"]:
                        dev_score = cand_single_hv
                elif pareto_eval["accepted"]:
                    dev_score = float(pareto_eval["new_hv"])
                elif args.fix and card["best"].get("values") and hc_pareto.vectors_equal(cand_vals, card["best"]["values"], objectives):
                    dev_score = float(pstate["hypervolume"])
                elif not card["paired"]:
                    dev_score = cand_single_hv
                row["values"] = cand_vals
                row["hypervolume"] = dev_score
            if measure_meta.get("early_stopped"):
                row["early_stopped"] = True
                row["runs_saved"] = measure_meta.get("runs_saved", 0)
            _append_run_log(run_log, f"✓ dev check finished: {number(dev_score)} ({dev_seconds:.1f}s)")
            if run_splits_parallel:
                _append_run_log(run_log, f"✓ blind val split finished ({val_seconds:.1f}s)")
            elif card.get("val"):
                if (
                    not args.fix
                    and not objectives
                    and not card.get("prefer_simpler")
                    and _dev_cannot_beat_best(card, dev_score, best)
                ):
                    val_skipped = "dev_below_best"
                    row["val_skipped"] = val_skipped
                    row["dev_score"] = dev_score
                    _append_run_log(
                        run_log,
                        f"↷ skipped blind val split (select_on=min and dev {number(dev_score)} cannot beat best {number(best)})",
                    )
                else:
                    _set_running(folder, "try", phase="val", step=step, idea=args.idea, started_at=started_at)
                    _append_run_log(run_log, "● blind val split running (aggregate-only — per-case output suppressed)")
                    pstate_for_val = hc_pareto.load_pareto(folder) if objectives else None
                    val_score, val_seconds = measure_val(
                        card, pstate=pstate_for_val, raw_out=val_raw,
                        eval_cache=eval_cache, tree_fp=tree_fp, lock_fp=lock_fp_str,
                    )
                    _append_run_log(run_log, f"✓ blind val split finished ({val_seconds:.1f}s)")
            score = dev_score if val_skipped else select_score(card, dev_score, val_score)
            seconds = (time.monotonic() - split_t0) if run_splits_parallel else (dev_seconds + val_seconds)
        except Fail as error:
            undo(card)
            (folder / "pending-tree").unlink(missing_ok=True)
            lines = [ln.strip() for ln in str(error).splitlines() if ln.strip()]
            if not lines:
                why = "check failed"
            elif len(lines) == 1 or ": " in lines[0]:
                why = lines[0][:180]
            else:
                why = f"{lines[0]}: {lines[-1][:140]}"[:180]
            logged = append(folder, {**row, "result": "broke", "why": why})
            print(f"step {step} broke   {args.idea}\n{error}\nUndone. Full output: {folder / 'last.txt'}")
            for warning in stall_and_notes_warnings(folder, card, steps + [logged]):
                print(warning)
            return
        row.update(score=score, seconds=round(seconds, 2))
        if val_score is not None:
            row["dev_score"] = dev_score
            row["val_score"] = val_score
        eps_tie = 1e-12 * max(1.0, abs(best))
        held = (score >= best - eps_tie) if card["direction"] == "max" else (score <= best + eps_tie)
        strictly_better = (score > best + eps_tie) if card["direction"] == "max" else (score < best - eps_tie)
        accept_drop = bool(getattr(args, "accept_drop", False))
        if accept_drop and not args.fix:
            raise Fail("--accept-drop requires --fix (reserved for human-approved anti-exploit / correctness fixes).")
        pareto_held = bool(
            objectives
            and row.get("values")
            and card["best"].get("values")
            and hc_pareto.vectors_equal(row["values"], card["best"]["values"], objectives)
        )
        pareto_ok_raw = bool(pareto_eval and pareto_eval["accepted"]) if objectives else False
        pareto_below_min_gain = False
        if pareto_ok_raw and select_mode(card) == "dev" and card.get("min_gain"):
            hv_delta = float(pareto_eval["new_hv"]) - float(best)
            need_hv = threshold(card["min_gain"], best)
            if hv_delta < need_hv - 1e-12:
                pareto_below_min_gain = True
        pareto_ok = pareto_ok_raw and not pareto_below_min_gain
        simpler_keep = False
        simpler_delta = None
        simpler_eligible = (
            card.get("prefer_simpler")
            and not args.fix
            and ((pareto_held and not pareto_ok) if (objectives and select_mode(card) == "dev") else held)
        )
        if simpler_eligible:
            before_comp, after_comp = hc_archive.measure_diff_complexity(
                roots[0], locked=card.get("lock") or []
            )
            if hc_archive.is_strictly_simpler(before_comp, after_comp):
                simpler_keep = True
                simpler_delta = {
                    "lines": after_comp["lines"] - before_comp["lines"],
                    "regexes": after_comp["regexes"] - before_comp["regexes"],
                }
        stat_rejected = None
        if (
            not args.fix
            and card.get("stat_test")
            and better(card, score, best)
        ):
            stat_res = _run_split_stat_test(folder, card, dev_score, val_score, best, folder / "last.txt", val_raw.get("text", ""))
            if stat_res is not None:
                row["stat_test"] = stat_res
                if stat_res.get("sufficient") and not stat_res.get("significant"):
                    ci_part = (
                        f", 95% CI [{number(stat_res['ci_low'])}, {number(stat_res['ci_high'])}]"
                        if "ci_low" in stat_res
                        else ""
                    )
                    stat_rejected = (
                        f"stat test ({stat_res['method']}) not significant "
                        f"(p={stat_res['p_value']:.4f} > alpha={card.get('alpha', 0.05)}{ci_part}, n={stat_res['n']})"
                    )
        if stat_rejected and simpler_keep:
            # Strictly simpler edit that holds-or-improves score still qualifies under --prefer-simpler
            stat_rejected = None
        slice_rejected = None
        if card.get("slice_floor") is not None and not (args.fix and accept_drop):
            cand_rows = []
            for out_txt in measure_meta.get("run_outputs") or []:
                cand_rows.extend(hc_telemetry.parse_case_records(out_txt, direction=card["direction"]))
            if cand_rows:
                sl_rep = hc_generalize.compute_slice_report(folder, rows=[{"step": step, **r} for r in cand_rows])
                worst = sl_rep.get("worst_slice")
                floor_v = float(card["slice_floor"])
                if worst is not None and float(worst["pass_rate"]) < floor_v - 1e-9:
                    slice_rejected = (
                        f"slice floor violated: worst slice {worst['slice']!r} "
                        f"pass_rate={worst['pass_rate']:.2f} < floor={floor_v:.2f}"
                    )
        if objectives:
            if select_mode(card) != "dev":
                should_keep = better(card, score, best) or simpler_keep or (args.fix and (held or accept_drop))
            else:
                should_keep = pareto_ok or simpler_keep or (args.fix and (pareto_held or accept_drop))
        else:
            should_keep = better(card, score, best) or simpler_keep or (args.fix and (held or accept_drop))
        if stat_rejected or slice_rejected or not should_keep:
            try:
                hc_telemetry.record_run_outputs(
                    folder, measure_meta.get("run_outputs") or [], step=step, commit=git("rev-parse", "HEAD"),
                    direction=card["direction"],
                )
            except Exception:
                pass
            # Record non-incumbent stepping stone into MAP-Elites archive ONLY if guards pass (never archive guard failures).
            arch_note = ""
            try:
                lock_ok = not card["lock"] or fingerprint(card["lock"]) == card["fingerprint"]
                if lock_ok and len(roots) == 1:
                    guards_ok_for_arch = guards_passed_pre or (
                        failing_guards(card["guards"], card["timeout"], env=cache_env) is None
                    )
                    if guards_ok_for_arch:
                        last_txt = (folder / "last.txt").read_text(encoding="utf-8", errors="replace") if (folder / "last.txt").is_file() else ""
                        arch_res = hc_archive.record_archive_candidate(
                            folder, roots[0], card, score=score, step=step, idea=args.idea, output_text=last_txt, from_head=False,
                        )
                        if arch_res.get("stored"):
                            row["archive_cell"] = arch_res["cell"]
                            arch_note = f"  [archived niche: {arch_res['cell']}]"
            except Exception:
                pass
            delta_block, delta_summary = diff_check_outputs(folder / "best.txt", folder / "last.txt", card["direction"])
            if delta_summary:
                row["delta_summary"] = delta_summary
            undo(card)
            if stat_rejected:
                reason = stat_rejected
            elif slice_rejected:
                reason = slice_rejected
            elif pareto_below_min_gain:
                delta = abs(float(pareto_eval["new_hv"]) - best)
                need = threshold(card["min_gain"], best)
                reason = f"below min_gain (+{number(delta)} < {number(need)} — Pareto HV gain below threshold)"
            elif objectives and select_mode(card) == "dev" and pareto_eval is not None:
                reason = pareto_eval["reason"]
            elif args.fix:
                reason = "score got worse"
            elif strictly_better:
                delta = abs(score - best)
                need = threshold(card["min_gain"], best)
                reason = f"below min_gain (+{number(delta)} < {number(need)} — improved slightly; check run variance)"
            else:
                reason = "no gain"
            cb_warn = cassette_blindness_warning(folder, files_changed, delta_summary)
            if cb_warn:
                row["cassette_blind"] = True
            logged = append(folder, {**row, "result": "undone", "why": reason})
            extra = f"  [{reason}]" if (stat_rejected or slice_rejected or objectives or (strictly_better and not args.fix)) else ""
            split_info = _split_tag(card, dev_score, val_score, val_skipped=val_skipped)
            print(f"step {step} undone  {number(score)} (best {number(best)}){split_info}  {args.idea}{extra}{arch_note}\nOutput: {folder / 'last.txt'}")
            if delta_block:
                print(delta_block)
            if diff_lines >= BUNDLED_DIFF_LINES and (step - card["best"]["step"]) >= 2:
                print(
                    f"BUNDLED DIFF WARNING: undone step touched {diff_lines} lines across {len(files_changed)} file(s). "
                    "During a stall, isolate 1 causal edit and verify it flips >=1 missed case in a fast --probe before running full eval."
                )
            elif diff_lines >= MEGA_DIFF_LINES:
                print(
                    f"BUNDLED DIFF WARNING: undone step touched {diff_lines} lines across {len(files_changed)} file(s). "
                    f"Split unrelated hypotheses into atomic tries (<={MEGA_DIFF_LINES} lines) so regressions and holdout transfer stay attributable."
                )
            for warning in stall_and_notes_warnings(folder, card, steps + [logged]):
                print(warning)
            if cb_warn:
                print(cb_warn)
            arch_mode_warn = architecture_mode_warning(card, log_before + [logged])
            if arch_mode_warn:
                print(arch_mode_warn)
            p_warn = probe_warning(card, log_before + [logged])
            if p_warn:
                print(p_warn)
            r_warn = race_warning(folder, card, log_before + [logged])
            if r_warn:
                print(r_warn)
            for nw in noise_and_divergence_warnings(card, log_before + [logged]):
                print(nw)
            return
        if not guards_passed_pre:
            _set_running(folder, "try", phase="guards", step=step, idea=args.idea, started_at=started_at)
            _append_run_log(run_log, "● running post-check guards...")
            failed = failing_guards(
                card["guards"], card["timeout"], env=cache_env, log_path=run_log,
                cache=eval_cache, tree_fp=tree_fp, lock_fp=lock_fp_str,
            )
            if failed:
                _append_run_log(run_log, f"✗ guard failed: {failed[0]}")
                try:
                    hc_telemetry.record_run_outputs(
                        folder, measure_meta.get("run_outputs") or [], step=step, commit=git("rev-parse", "HEAD"),
                        direction=card["direction"],
                    )
                except Exception:
                    pass
                undo(card)
                append(folder, {**row, "result": "undone", "why": f"guard failed: {failed[0]}"})
                print(f"step {step} undone  {number(score)} but guard failed: {failed[0]}\n{failed[1]}")
                return
            _append_run_log(run_log, "✓ post-check guards passed")
    finally:
        cache_path.unlink(missing_ok=True)
        _clear_running(folder)
    try:
        moved = card["lock"] and fingerprint(card["lock"]) != card["fingerprint"]
    except Fail:
        moved = True
    if moved:
        undo(card)
        append(folder, {**row, "result": "broke", "why": "the check or a guard changed a locked file"})
        print(f"step {step} broke   {args.idea}\nThe check or a guard changed a locked file.\nUndone.")
        return
    big = too_big(changed_files(roots))
    if big:
        undo(card)
        append(folder, {**row, "result": "broke", "why": f"would commit a file over {COMMIT_LIMIT // 1_000_000} MB: {big[0]}"})
        print(f"step {step} broke   {args.idea}\nWould commit a file over {COMMIT_LIMIT // 1_000_000} MB: {big[0]}\n"
              f"Write big output under .hill-climb/{card['name']}/data/.\nUndone.")
        return
    commit(roots, f"climb({card['name']}): step {step} {args.idea}\n\nscore {number(score)}, was {number(best)}")
    keep_output(folder)
    if val_raw.get("text"):
        hashed_val = _hashed_val_case_lines(val_raw["text"])
        if hashed_val:
            (folder / ".val-scores.txt").write_text(hashed_val, encoding="utf-8")
    head_commit = git("rev-parse", "HEAD")
    try:
        hc_telemetry.record_run_outputs(
            folder, measure_meta.get("run_outputs") or [], step=step, commit=head_commit,
            direction=card["direction"],
        )
    except Exception:
        pass
    best_obj = {"score": score, "commit": head_commit, "step": step}
    if val_score is not None:
        best_obj["dev_score"] = dev_score
        best_obj["val_score"] = val_score
    if objectives and row.get("values") is not None:
        best_obj["values"] = row.get("values")
    if objectives and pareto_eval is not None and (pareto_eval["accepted"] or simpler_keep or (args.fix and (accept_drop or pareto_held)) or select_mode(card) != "dev"):
        head_tree = git("rev-parse", "HEAD^{tree}")
        if pareto_eval["accepted"]:
            new_pstate = pareto_eval["state"]
            for pt in new_pstate["frontier"]:
                if pt["step"] == step and not pt.get("commit"):
                    pt["commit"] = head_commit
                    pt["tree"] = head_tree
        elif (args.fix or simpler_keep) and pareto_held and select_mode(card) == "dev":
            new_pstate = hc_pareto.load_pareto(folder)
            if new_pstate is not None:
                for pt in new_pstate.get("frontier") or []:
                    if hc_pareto.vectors_equal(pt.get("values") or {}, row.get("values") or {}, objectives):
                        pt["commit"] = head_commit
                        pt["tree"] = head_tree
                        pt["step"] = step
                        break
                dev_score = float(new_pstate["hypervolume"])
                score = select_score(card, dev_score, val_score)
                row["score"] = score
                row["hypervolume"] = dev_score
                best_obj["score"] = score
        elif args.fix and accept_drop:
            cur_p = hc_pareto.load_pareto(folder) or {}
            ref_vec = cur_p.get("reference")
            scales_vec = cur_p.get("scales") or {}
            cand_v = row.get("values") or {}
            if ref_vec:
                new_hv = float(hc_pareto.compute_hypervolume([cand_v], ref_vec, scales_vec, objectives))
                new_pstate = {
                    **cur_p,
                    "frontier": [{"step": step, "values": cand_v, "commit": head_commit, "tree": head_tree, "idea": args.idea}],
                    "hypervolume": new_hv,
                }
            else:
                new_pstate = hc_pareto.init_pareto_state(
                    objectives, cand_v, commit=head_commit, tree=head_tree, idea=args.idea,
                )
                if new_pstate.get("frontier"):
                    new_pstate["frontier"][0]["step"] = step
                new_hv = float(new_pstate["hypervolume"])
            dev_score = new_hv
            score = select_score(card, dev_score, val_score)
            row["score"] = score
            row["hypervolume"] = dev_score
            if val_score is not None:
                row["dev_score"] = dev_score
                best_obj["dev_score"] = dev_score
            best_obj["score"] = score
        else:
            new_pstate = hc_pareto.load_pareto(folder)
            if new_pstate is not None and select_mode(card) != "dev" and row.get("values") is not None:
                fr = list(new_pstate.get("frontier") or [])
                fr = [p for p in fr if p.get("step") != step]
                fr.append({
                    "step": step,
                    "values": row["values"],
                    "commit": head_commit,
                    "tree": head_tree,
                    "idea": args.idea,
                    "val_score": val_score,
                })
                new_pstate = {**new_pstate, "frontier": fr}
        if new_pstate is not None:
            git("update-ref", f"refs/hillclimb/{card['name']}/pareto/step-{step}", head_commit)
            hc_pareto.save_pareto(folder, new_pstate)
            row["frontier_size"] = len(new_pstate.get("frontier") or [])
        if (folder / "best.txt").is_file():
            f_dir = folder / "frontier_outputs"
            f_dir.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(folder / "best.txt", f_dir / f"step-{step}.txt")
        best_obj["values"] = row.get("values")
    card["best"] = best_obj
    save(folder, card)
    kept_entry = {**row, "result": "kept", "gain": True if pareto_ok else better(card, score, best)}
    if simpler_keep:
        kept_entry["simpler"] = True
        kept_entry["complexity_delta"] = simpler_delta
    if accept_drop and not held:
        kept_entry["accepted_drop"] = True
    try:
        if len(roots) == 1:
            kept_out = (folder / "best.txt").read_text(encoding="utf-8", errors="replace") if (folder / "best.txt").is_file() else ""
            arch_res = hc_archive.record_archive_candidate(
                folder, roots[0], card, score=score, step=step, idea=args.idea, output_text=kept_out, from_head=True,
            )
            if arch_res.get("stored"):
                kept_entry["archive_cell"] = arch_res["cell"]
    except Exception:
        pass
    append(folder, kept_entry)
    drop_note = " [human-approved anti-exploit drop]" if (accept_drop and not held) else ""
    simpler_note = (
        f" [simpler: {simpler_delta['lines']:+d} lines, {simpler_delta['regexes']:+d} regexes]"
        if simpler_keep and simpler_delta
        else ""
    )
    pareto_note = (
        f" [pareto frontier={row.get('frontier_size', 1)}: {hc_pareto.format_values(row['values'], objectives)}]"
        if objectives and row.get("values")
        else ""
    )
    split_info = _split_tag(card, dev_score, val_score)
    print(f"step {step} kept    {number(score)} (was {number(best)}, start {number(card['baseline'])}){split_info}  {args.idea}{drop_note}{simpler_note}{pareto_note}")
    if diff_lines >= MEGA_DIFF_LINES:
        print(
            f"BUNDLED DIFF WARNING: kept step touched {diff_lines} lines across {len(files_changed)} file(s) — "
            f"prefer smaller atomic tries (<={MEGA_DIFF_LINES} lines) so each hypothesis's holdout transfer stays attributable."
        )
    sel_reached = reached(card, score)
    prev_sel_reached = reached(card, best)
    has_ht = _has_holdout_target(card)
    log_now = rows(folder)
    holdouts_now = _post_relock_holdouts(log_now)
    if sel_reached and (not has_ht or not prev_sel_reached):
        if card.get("holdout") and not card.get("holdout_once"):
            _set_running(folder, "holdout", phase="holdout", step=step, idea="bar reached holdout check")
        holdout = None
        try:
            holdout = None if card.get("holdout_once") else run_holdout(folder, card, "bar reached")
        except Fail as exc:
            print(f"Holdout check at bar failed ({exc}) — kept step stands; run `climb.py holdout {card['name']} --why final` once resolved.")
        finally:
            _clear_running(folder)
        log_now = rows(folder)
        holdouts_now = _post_relock_holdouts(log_now)
        if bar_fully_reached(card, score, holdouts_now, log_now):
            ht_msg = f" and holdout {number(holdouts_now[-1]['score'])} meets holdout bar {number(card['holdout_target'])}" if card.get("holdout_target") is not None and holdouts_now else ""
            print(f"BAR REACHED: {number(score)} meets {number(card['target'])}{ht_msg}. The card says: {card['after']}.")
            if holdout is not None:
                print(f"Holdout now {number(holdout)}. Compare it with the holdout baseline before you claim a win.")
                warn = holdout_transfer_warning(card, holdouts_now) or low_transfer_warning(card, holdouts_now)
                if warn:
                    print(warn)
            print(f"Pre-ship audit: run `climb.py audit {card['name']}` and a fresh-context Adversarial Win Audit before confirming criteria or merging.")
        else:
            stale_n = kept_since_holdout(log_now)
            h_cur = (
                f"{number(holdouts_now[-1]['score'])} (stale: {stale_n} kept step(s) since holdout)"
                if holdouts_now and stale_n > 0
                else (number(holdouts_now[-1]["score"]) if holdouts_now else "not yet run")
            )
            print(
                f"SELECTION BAR REACHED ({number(score)} meets {number(card['target'])}), "
                f"BUT HOLDOUT TARGET NOT MET ({h_cur} vs {_holdout_target_label(card)}) — "
                "keep generalizing; visible/selection target alone is not victory."
            )
            if card.get("holdout_once") and not holdouts_now:
                print(f"When ready for the one-shot blind test, run: climb.py holdout {card['name']} --why final")
            if holdout is not None:
                warn = holdout_transfer_warning(card, holdouts_now) or low_transfer_warning(card, holdouts_now)
                if warn:
                    print(warn)
    elif card.get("holdout") and not card.get("holdout_once"):
        since_h = kept_since_holdout(log_now)
        every = card.get("holdout_every")
        if every and since_h >= every:
            _set_running(folder, "holdout", phase="holdout", step=step, idea=f"checkpoint step {step}")
            try:
                h_score = run_holdout(folder, card, f"checkpoint step {step}")
                log_now = rows(folder)
                holdouts_now = _post_relock_holdouts(log_now)
                if len(holdouts_now) >= 2:
                    h0 = holdouts_now[0]["score"]
                    print(
                        f"Holdout checkpoint: {number(h0)} -> {number(h_score)} ({_signed_delta(h_score - h0)}), "
                        f"visible {number(card['baseline'])} -> {number(score)} ({_signed_delta(score - card['baseline'])})."
                    )
                    warn = holdout_transfer_warning(card, holdouts_now) or low_transfer_warning(card, holdouts_now)
                    if warn:
                        print(warn)
                else:
                    print(f"Holdout checkpoint: {number(h_score)} (visible {number(score)}).")
                if has_ht and bar_fully_reached(card, score, holdouts_now, log_now):
                    print(
                        f"BAR REACHED: holdout {number(h_score)} meets holdout bar {_holdout_target_label(card)}. "
                        f"The card says: {card['after']}."
                    )
                    print(f"Pre-ship audit: run `climb.py audit {card['name']}` and a fresh-context Adversarial Win Audit before confirming criteria or merging.")
            except Fail as error:
                print(f"Warning: automatic holdout checkpoint failed ({str(error).splitlines()[0]}). Kept step stands.")
            finally:
                _clear_running(folder)
        else:
            cp_warn = holdout_checkpoint_warning(card, log_now)
            if cp_warn:
                print(cp_warn)
        if sel_reached and has_ht and not holdout_reached(card, holdouts_now, log_now):
            h_cur = number(holdouts_now[-1]["score"]) if holdouts_now else "not yet run"
            print(
                f"Holdout target still unmet ({h_cur} vs {_holdout_target_label(card)}) — "
                "keep generalizing before claiming BAR REACHED."
            )
    if not bar_fully_reached(card, score, holdouts_now, log_now):
        arch_mode_warn = architecture_mode_warning(card, log_now)
        if arch_mode_warn:
            print(arch_mode_warn)
        p_warn = probe_warning(card, log_now)
        if p_warn:
            print(p_warn)
        r_warn = race_warning(folder, card, log_now)
        if r_warn:
            print(r_warn)
        for nw in noise_and_divergence_warnings(card, log_now):
            print(nw)


_EXCUSE_CLAIM_RE = re.compile(
    r"\b(?:ceiling|impossible|cannot\s+be|physically|unsolvable|maxed\s+out|hard\s+limit|structural\s+limit|"
    r"requires?\s+(?:a\s+)?(?:paid|new|secondary|external|third[- ]party)|api\s+key|provider\s+key|buy\s+a|vendor)\b",
    re.IGNORECASE,
)


def _signed_delta(delta):
    sign = "+" if delta >= 0 else "-"
    return f"{sign}{number(abs(delta))}"


def kept_since_holdout(log):
    """Count kept steps or relocks since the last holdout run (or since start if no holdout run yet)."""
    last_h_idx = -1
    for idx, row in enumerate(log):
        if row.get("kind") == "holdout":
            last_h_idx = idx
    return sum(
        1 for row in log[last_h_idx + 1:]
        if (row.get("kind") == "step" and row.get("result") == "kept") or row.get("kind") == "relock"
    )


def holdout_checkpoint_warning(card, log):
    """Warn when a climb with holdout has accumulated kept steps without a mid-climb transfer check."""
    if not card.get("holdout") or card.get("holdout_once"):
        return None
    holdouts = [row for row in log if row.get("kind") == "holdout"]
    if bar_fully_reached(card, card["best"]["score"], holdouts, log):
        return None
    since_h = kept_since_holdout(log)
    cadence = card.get("holdout_every") or HOLDOUT_CHECKPOINT_KEPT
    if since_h < cadence:
        return None
    return (
        f"HOLDOUT CHECKPOINT DUE: {since_h} kept step(s) since the last blind holdout check. "
        f"Run: climb.py holdout {card['name']} --why checkpoint  "
        "(verifies visible gains actually transfer to unseen cases before investing more steps)."
    )


_GENERIC_METRIC_WORDS = frozenset({
    "score", "total", "overall", "mean", "median", "average", "count", "passed", "failed",
    "valid", "error", "errors", "metric", "metrics", "output", "result", "results", "status",
    "latency", "memory", "speed", "email", "emails", "phone", "title", "fields", "tier",
    "verdict", "verified", "sample", "cases", "floor", "checks", "guards", "recall", "precision",
    "accuracy", "throughput", "duration", "runtime", "tokens", "bytes", "queries", "requests",
    "summary", "baseline", "target", "ratio", "delta", "spread", "integrity", "deliverable",
    "legacy", "ship", "gate", "pillar", "pillars", "cassette", "saved", "missing",
})
_TEST_FILE_RE = re.compile(r"(?:^|/)(?:tests?|specs?|fixtures?|__tests__)/|(?:_test|\.test|\.spec)\.", re.I)
_COMPILED_ARTIFACT_RE = re.compile(
    r"(?:^|/)(?:dist|build|out|\.next|vendor|node_modules)/|\.(?:min|bundle)\.(?:js|mjs|cjs|css)$|\.map$",
    re.I,
)
_QUOTED_LITERAL_RE = re.compile(r"""(['"])([^'"\\\n]{5,80})\1""")


_SUMMARY_BAR_LINE_RE = re.compile(r"\[(?:PASS|FAIL|OK|WARN|SKIP)\]|\(bar\s*[<>]=?|===", re.I)


def _extract_case_identifiers(best_text):
    """Extract non-generic benchmark case identifiers from best.txt (format-agnostic)."""
    filtered_lines = [
        ln for ln in (best_text or "").splitlines()
        if not _SUMMARY_BAR_LINE_RE.search(ln)
    ]
    metrics, _ = _extract_case_metrics("\n".join(filtered_lines))
    idents = set()
    for key in metrics:
        base = key.split(".", 1)[0]
        low = base.lower()
        if len(low) < 5 or low in _GENERIC_METRIC_WORDS or low in _NOISE_METRIC_KEYS or low in _TABULAR_SKIP_KEYS:
            continue
        idents.add(base)
    return sorted(idents)


def _preexisting_in_prod(ident, start_commit, locked):
    """Return True if ident already appeared in non-locked, non-test files at start_commit."""
    out = git("grep", "-I", "-i", "-F", "-l", "--", ident, start_commit, check=False)
    if not out:
        return False
    prefix = f"{start_commit}:"
    for raw in out.splitlines():
        path = raw[len(prefix):] if raw.startswith(prefix) else raw
        if not path or path.startswith(".hill-climb/") or _TEST_FILE_RE.search(path) or _COMPILED_ARTIFACT_RE.search(path):
            continue
        if locked and not outside([path], locked):
            continue
        return True
    return False


def scan_case_id_leaks(card, folder):
    """Scan added string literals in non-locked, non-test code diff for benchmark case IDs from best.txt."""
    best_path = folder / "best.txt"
    start_commit = card.get("start_commit")
    if not best_path.exists() or not start_commit:
        return []
    try:
        idents = _extract_case_identifiers(best_path.read_text(errors="replace")[:FILE_LIMIT])
    except OSError:
        return []
    if not idents:
        return []
    patterns = [(ident, re.compile(rf"(?<![a-z0-9]){re.escape(ident.lower())}(?![a-z0-9])")) for ident in idents]
    diff_text = git("diff", "-U0", f"{start_commit}..HEAD", check=False)
    if not diff_text:
        return []
    locked = card.get("lock") or []
    preexisting_cache = {}
    hits = []
    seen = set()
    cur_file = ""
    skip_file = True
    for line in diff_text.splitlines():
        if line.startswith("+++ b/"):
            cur_file = line[6:]
            is_locked = bool(locked) and not outside([cur_file], locked)
            skip_file = is_locked or bool(_TEST_FILE_RE.search(cur_file)) or bool(_COMPILED_ARTIFACT_RE.search(cur_file)) or cur_file.startswith(".hill-climb/")
        elif not skip_file and line.startswith("+") and not line.startswith("+++"):
            for _, lit in _QUOTED_LITERAL_RE.findall(line):
                lit_low = lit.lower()
                for ident, pat in patterns:
                    if pat.search(lit_low):
                        key = (cur_file, ident.lower())
                        if key in seen:
                            continue
                        if ident.lower() not in preexisting_cache:
                            preexisting_cache[ident.lower()] = _preexisting_in_prod(ident, start_commit, locked)
                        if preexisting_cache[ident.lower()]:
                            continue
                        seen.add(key)
                        hits.append({"file": cur_file, "identifier": ident, "literal": lit[:80]})
                        if len(hits) >= 20:
                            return hits
    return hits


def holdout_transfer_warning(card, holdouts):
    """Return an overfit warning when visible score improved but holdout stayed flat or regressed."""
    if len(holdouts) < 2:
        return None
    baseline = card["baseline"]
    best = card["best"]["score"]
    direction = card["direction"]
    v0 = holdouts[0].get("visible")
    v1 = holdouts[-1].get("visible")
    if isinstance(v0, (int, float)) and isinstance(v1, (int, float)):
        vis_start, vis_end = float(v0), float(v1)
    else:
        vis_start, vis_end = float(baseline), float(best)
    dev_gain = (vis_end - vis_start) if direction == "max" else (vis_start - vis_end)
    if dev_gain <= 1e-9:
        return None
    h0 = holdouts[0]["score"]
    h1 = holdouts[-1]["score"]
    h_gain = (h1 - h0) if direction == "max" else (h0 - h1)
    if h_gain > 1e-9:
        return None
    status = "regressed" if h_gain < -1e-9 else "stayed flat (zero transfer)"
    dev_delta = _signed_delta(vis_end - vis_start)
    h_delta = _signed_delta(h1 - h0)
    return (
        f"OVERFIT WARNING: visible improved {number(vis_start)} -> {number(vis_end)} ({dev_delta}) "
        f"while holdout {status} {number(h0)} -> {number(h1)} ({h_delta}). "
        f"Investigate why gains did not transfer before confirming holdout criteria or merging."
    )


_ADDED_REGEX_RE = re.compile(r"\b(?:re\.(?:compile|search|match|findall|fullmatch|sub|finditer)\s*\(|new\s+RegExp\s*\()")


def audit_diff_generalization(card):
    """Measure added production LOC and regex density across start_commit..HEAD (ignoring locked & test files)."""
    start_commit = card.get("start_commit")
    if not start_commit:
        return {"added_prod_lines": 0, "added_regexes": 0, "prod_files": 0, "touched_prod_files": []}
    diff_text = git("diff", "-U0", f"{start_commit}..HEAD", check=False)
    if not diff_text:
        return {"added_prod_lines": 0, "added_regexes": 0, "prod_files": 0, "touched_prod_files": []}
    locked = card.get("lock") or []
    added_lines = 0
    added_regexes = 0
    prod_files = set()
    cur_file = ""
    skip_file = True
    for line in diff_text.splitlines():
        if line.startswith("+++ b/"):
            cur_file = line[6:]
            is_locked = bool(locked) and not outside([cur_file], locked)
            skip_file = is_locked or bool(_TEST_FILE_RE.search(cur_file)) or bool(_COMPILED_ARTIFACT_RE.search(cur_file)) or cur_file.startswith(".hill-climb/")
        elif not skip_file and line.startswith("+") and not line.startswith("+++"):
            body = line[1:].strip()
            if not body or body.startswith("#") or body.startswith("//"):
                continue
            added_lines += 1
            prod_files.add(cur_file)
            added_regexes += len(_ADDED_REGEX_RE.findall(body))
    return {
        "added_prod_lines": added_lines,
        "added_regexes": added_regexes,
        "prod_files": len(prod_files),
        "touched_prod_files": sorted(prod_files),
    }


def audit_codebase_heuristic_density(touched_prod_files):
    """Scan full contents of touched production files to expose pre-existing LOC/regex monolith accretion."""
    root = repo()
    total_lines = 0
    total_regexes = 0
    per_file = []
    for rel in touched_prod_files or []:
        path = root / rel
        if not path.is_file():
            continue
        try:
            if path.stat().st_size > 2_500_000:
                continue
            text = path.read_text(errors="replace")
        except OSError:
            continue
        lines = len(text.splitlines())
        regexes = len(_ADDED_REGEX_RE.findall(text))
        total_lines += lines
        total_regexes += regexes
        per_file.append({"file": rel, "lines": lines, "regexes": regexes})
    per_file.sort(key=lambda item: (-item["regexes"], -item["lines"], item["file"]))
    return {
        "touched_prod_total_lines": total_lines,
        "touched_prod_total_regexes": total_regexes,
        "heavy_files": per_file[:3],
    }


def _split_scale_info(card, holdouts):
    """Determine whether Dev and Holdout share a raw unit, have distinct target/baseline spans, or have incommensurable HV vs scalar units."""
    if not holdouts:
        return {"mode": "raw", "dev_span": None, "ho_span": None}
    direction = card.get("direction") or "max"
    baseline = card.get("baseline")
    target = card.get("target")
    ho_target = card.get("holdout_target")
    h0 = holdouts[0].get("score")
    v0 = holdouts[0].get("visible")
    if not isinstance(v0, (int, float)):
        v0 = baseline
    if (
        isinstance(baseline, (int, float))
        and isinstance(target, (int, float))
        and isinstance(ho_target, (int, float))
        and isinstance(h0, (int, float))
    ):
        dev_dir_span = (float(target) - float(baseline)) if direction == "max" else (float(baseline) - float(target))
        ho_dir_span = (float(ho_target) - float(h0)) if direction == "max" else (float(h0) - float(ho_target))
        if dev_dir_span > 1e-9 and ho_dir_span > 1e-9:
            rel_diff = abs(dev_dir_span - ho_dir_span) / max(dev_dir_span, ho_dir_span)
            if rel_diff > 0.15:
                return {"mode": "target_normalized", "dev_span": dev_dir_span, "ho_span": ho_dir_span}
    if card.get("objectives"):
        modes = {row.get("holdout_mode") for row in holdouts}
        if modes != {"hypervolume"}:
            return {"mode": "incommensurable_hv_scalar", "dev_span": None, "ho_span": None}
    if (
        (target is None or ho_target is None)
        and isinstance(v0, (int, float))
        and isinstance(h0, (int, float))
        and abs(float(v0)) > 1e-9
        and abs(float(h0)) > 1e-9
        and max(abs(float(v0)), abs(float(h0))) > 1.0
        and (float(v0) * float(h0) > 0)
    ):
        ratio_mag = max(abs(float(v0)), abs(float(h0))) / min(abs(float(v0)), abs(float(h0)))
        if ratio_mag >= 1.5:
            return {"mode": "baseline_normalized", "dev_span": abs(float(v0)), "ho_span": abs(float(h0))}
    return {"mode": "raw", "dev_span": None, "ho_span": None}


def _normalized_transfer_ratio(card, holdouts, win_dev_gain, h_gain):
    """Return scale-aware transfer ratio (None when units are incommensurable HV vs scalar without dual targets)."""
    if h_gain is None or win_dev_gain <= 1e-9:
        return None
    scale = _split_scale_info(card, holdouts)
    if scale["mode"] == "incommensurable_hv_scalar":
        return None
    if scale["mode"] in ("target_normalized", "baseline_normalized"):
        dev_prog = win_dev_gain / scale["dev_span"]
        ho_prog = h_gain / scale["ho_span"]
        return round(ho_prog / dev_prog, 3) if dev_prog > 1e-9 else None
    return round(h_gain / win_dev_gain, 3)


def holdout_trajectory_introspection(card, holdouts):
    """Analyze checkpoint-by-checkpoint transfer, post-peak Dev saturation, and widening Dev-Holdout gaps."""
    direction = card["direction"]
    baseline = card["baseline"]
    best = card["best"]["score"]
    if len(holdouts) < 2:
        return {
            "checkpoints": [],
            "plateau_warning": None,
            "gap_widening_warning": None,
            "start_gap": None,
            "current_gap": None,
            "gap_delta": None,
            "post_plateau_transfer": None,
        }
    norm = (lambda new, old: new - old) if direction == "max" else (lambda new, old: old - new)
    pts = []
    for idx, row in enumerate(holdouts):
        h_val = row.get("score")
        if not isinstance(h_val, (int, float)):
            continue
        v_val = row.get("visible")
        if not isinstance(v_val, (int, float)):
            v_val = baseline if idx == 0 else best
        pts.append({"idx": idx, "visible": float(v_val), "holdout": float(h_val), "why": row.get("why") or "holdout"})
    if len(pts) < 2:
        return {
            "checkpoints": [],
            "plateau_warning": None,
            "gap_widening_warning": None,
            "start_gap": None,
            "current_gap": None,
            "gap_delta": None,
            "post_plateau_transfer": None,
        }

    scale = _split_scale_info(card, holdouts)
    h0 = pts[0]["holdout"]
    v0 = pts[0]["visible"]
    checkpoints = []
    for idx, pt in enumerate(pts):
        seg_dev = norm(pt["visible"], pts[idx - 1]["visible"]) if idx > 0 else 0.0
        seg_h = norm(pt["holdout"], pts[idx - 1]["holdout"]) if idx > 0 else 0.0
        cum_dev = norm(pt["visible"], v0)
        cum_h = norm(pt["holdout"], h0)
        if scale["mode"] in ("target_normalized", "baseline_normalized"):
            seg_dev_u = seg_dev / scale["dev_span"]
            seg_h_u = seg_h / scale["ho_span"]
            cum_dev_u = cum_dev / scale["dev_span"]
            cum_h_u = cum_h / scale["ho_span"]
            seg_tr = round(seg_h_u / seg_dev_u, 3) if idx > 0 and seg_dev_u > 1e-9 else None
            cum_tr = round(cum_h_u / cum_dev_u, 3) if idx > 0 and cum_dev_u > 1e-9 else None
            gap = cum_dev_u - cum_h_u
        elif scale["mode"] == "incommensurable_hv_scalar":
            seg_tr = None
            cum_tr = None
            gap = 0.0
        else:
            seg_tr = round(seg_h / seg_dev, 3) if idx > 0 and seg_dev > 1e-9 else None
            cum_tr = round(cum_h / cum_dev, 3) if idx > 0 and cum_dev > 1e-9 else None
            gap = (pt["visible"] - pt["holdout"]) if direction == "max" else (pt["holdout"] - pt["visible"])
        checkpoints.append({
            "index": idx,
            "why": pt["why"],
            "visible": pt["visible"],
            "holdout": pt["holdout"],
            "seg_dev_gain": round(seg_dev, 6),
            "seg_holdout_gain": round(seg_h, 6),
            "seg_transfer": seg_tr,
            "cum_transfer": cum_tr,
            "gap": round(gap, 6),
        })

    # 1. Detect Holdout Plateau / Dev Saturation after an earlier checkpoint
    min_g = threshold(card.get("min_gain", 0), baseline)
    target = card.get("target")
    target_span = abs(target - baseline) if isinstance(target, (int, float)) else 0.0
    sat_floor = max(min_g * 2.0, target_span * 0.18, 0.01) if (min_g > 0 or target_span > 0) else max(0.015, abs(baseline) * 0.02)
    last_pt = pts[-1]
    plateau_warning = None
    post_plateau_transfer = None
    best_cand = None
    if len(pts) >= 3:
        for i in range(1, len(pts) - 1):
            early_dev = norm(pts[i]["visible"], v0)
            early_h = norm(pts[i]["holdout"], h0)
            after_dev = norm(last_pt["visible"], pts[i]["visible"])
            after_h = norm(last_pt["holdout"], pts[i]["holdout"])
            if early_h > 1e-9 and after_dev >= sat_floor:
                if scale["mode"] in ("target_normalized", "baseline_normalized"):
                    inc_tr = (after_h / scale["ho_span"]) / (after_dev / scale["dev_span"])
                elif scale["mode"] == "incommensurable_hv_scalar":
                    # Only flag plateau on incommensurable HV vs scalar when holdout actually stalled/regressed.
                    inc_tr = 0.0 if after_h <= 1e-9 else 1.0
                else:
                    inc_tr = after_h / after_dev
                if inc_tr < 0.15:
                    if best_cand is None or after_dev > best_cand["after_dev"]:
                        best_cand = {
                            "i": i,
                            "pt": pts[i],
                            "early_dev": early_dev,
                            "early_h": early_h,
                            "after_dev": after_dev,
                            "after_h": after_h,
                            "inc_tr": inc_tr,
                        }
    if best_cand is not None:
        post_plateau_transfer = round(best_cand["inc_tr"], 3)
        pct = round(best_cand["inc_tr"] * 100)
        ep = best_cand["pt"]
        plateau_warning = (
            f"HOLDOUT PLATEAU / DEV SATURATION WARNING: after checkpoint #{best_cand['i']} "
            f"(visible {number(ep['visible'])}, holdout {number(ep['holdout'])}), visible climbed "
            f"{_signed_delta(last_pt['visible'] - ep['visible'])} -> {number(last_pt['visible'])} "
            f"while blind holdout moved {_signed_delta(last_pt['holdout'] - ep['holdout'])} -> {number(last_pt['holdout'])} "
            f"({pct}% incremental transfer). Dev cases appear saturated or boosted by Dev-only heuristics."
        )

    # 2. Detect large and widening absolute Dev-vs-Holdout gap
    start_gap = checkpoints[0]["gap"]
    current_gap = checkpoints[-1]["gap"]
    gap_delta = round(current_gap - start_gap, 6)
    gap_widening_warning = None
    if scale["mode"] in ("target_normalized", "baseline_normalized"):
        if current_gap >= 0.15 and gap_delta >= 0.05:
            gap_widening_warning = (
                f"DEV-HOLDOUT GAP WIDENING WARNING: scale-normalized visible-vs-holdout gap widened from "
                f"{round(start_gap * 100)}% -> {round(current_gap * 100)}% "
                f"(visible {number(last_pt['visible'])} vs holdout {number(last_pt['holdout'])}). "
                "Stop squeezing the same Dev split — diagnose baseline Dev privilege or architectural asymmetry."
            )
    elif scale["mode"] == "raw":
        scale_ref = max(abs(last_pt["visible"]), abs(baseline), 1e-6)
        if current_gap >= max(0.08, scale_ref * 0.10) and gap_delta >= max(0.01, scale_ref * 0.015):
            gap_widening_warning = (
                f"DEV-HOLDOUT GAP WIDENING WARNING: visible-vs-holdout gap widened from {number(start_gap)} -> {number(current_gap)} "
                f"({_signed_delta(gap_delta)} wider; visible {number(last_pt['visible'])} vs holdout {number(last_pt['holdout'])}). "
                "Stop squeezing the same Dev split — diagnose baseline Dev privilege or architectural asymmetry."
            )

    return {
        "checkpoints": checkpoints,
        "plateau_warning": plateau_warning,
        "gap_widening_warning": gap_widening_warning,
        "start_gap": start_gap,
        "current_gap": current_gap,
        "gap_delta": gap_delta,
        "post_plateau_transfer": post_plateau_transfer,
        "scale_mode": scale["mode"],
    }


def move37_introspection_actions(card, trajectory, density, *, has_divergence):
    """Produce concrete Move-37 architectural diagnostic moves when Dev-Holdout divergence is detected."""
    if not has_divergence:
        return []
    actions = [
        (
            f"Ablate legacy Dev privilege: run `climb.py race start ablation --name {card['name']}` disabling "
            "legacy domain-specific shortcuts/heuristics to measure how much of Dev's score is inherited Dev-split privilege vs real general capability."
        ),
        (
            "Invert static rules into runtime compilation: if Dev cases hit hardcoded domain paths, queries, or synonym tables that unseen Holdout cases miss, "
            "replace build-time regex rules with a cached runtime strategy compiler driven by each task's own brief/spec/seed inputs."
        ),
        (
            "Expand or rotate Dev coverage: when incremental Holdout transfer stalls (<15%) while Dev keeps climbing, "
            "stop tuning the saturated Dev split and add fresh unseen Dev cases (or optimize worst-case/min-case score)."
        ),
    ]
    if density.get("heavy_files"):
        top = density["heavy_files"][0]
        if top["lines"] >= 5000 or top["regexes"] >= 150:
            actions[0] = (
                f"Ablate legacy Dev privilege in {top['file']} ({top['lines']} LOC / {top['regexes']} regexes): "
                f"run `climb.py race start ablation --name {card['name']}` disabling legacy domain-specific paths to quantify Dev-split privilege."
            )
    return actions


def low_transfer_warning(card, holdouts, min_ratio=LOW_TRANSFER_RATIO):
    """Warn when holdout improved only weakly (<min_ratio transfer) relative to a material visible gain."""
    if len(holdouts) < 2 or holdout_transfer_warning(card, holdouts):
        return None
    baseline = card["baseline"]
    best = card["best"]["score"]
    direction = card["direction"]
    dev_gain = (best - baseline) if direction == "max" else (baseline - best)
    h0 = holdouts[0]["score"]
    h1 = holdouts[-1]["score"]
    h_gain = (h1 - h0) if direction == "max" else (h0 - h1)
    if h_gain <= 1e-9:
        return None
    v0 = holdouts[0].get("visible")
    v1 = holdouts[-1].get("visible")
    if isinstance(v0, (int, float)) and isinstance(v1, (int, float)) and abs(v1 - v0) > 1e-9:
        win_dev_gain = (v1 - v0) if direction == "max" else (v0 - v1)
        vis_delta = _signed_delta(v1 - v0)
    else:
        win_dev_gain = dev_gain
        vis_delta = _signed_delta(best - baseline)
    if win_dev_gain <= 1e-9:
        return None
    min_g = threshold(card.get("min_gain", 0), baseline)
    target = card.get("target")
    target_span = abs(target - baseline) if isinstance(target, (int, float)) else 0.0
    floor = max(min_g * 2.0, target_span * 0.15) if (min_g > 0 or target_span > 0) else max(0.02, abs(baseline) * 0.03)
    if win_dev_gain < floor:
        return None
    ratio = _normalized_transfer_ratio(card, holdouts, win_dev_gain, h_gain)
    if ratio is None or ratio >= min_ratio:
        return None
    pct = round(ratio * 100)
    return (
        f"LOW TRANSFER WARNING: only {pct}% of visible gain ({vis_delta}) transferred to blind holdout "
        f"({_signed_delta(h1 - h0)}) — check for domain/category-specific overfitting or mega-bundled edits before claiming victory."
    )


def probe_warning(card, log):
    """Nudge the agent to set a fast --probe when full checks average >= SLOW_CHECK_PROBE_SECONDS."""
    if card.get("probe"):
        return None
    holdouts = [row for row in log if row.get("kind") == "holdout"]
    if bar_fully_reached(card, card["best"]["score"], holdouts, log):
        return None
    timed = [
        row["seconds"]
        for row in log
        if isinstance(row.get("seconds"), (int, float)) and row.get("kind") in ("baseline", "step")
    ]
    if len(timed) < 2:
        return None
    avg = sum(timed) / len(timed)
    if avg < SLOW_CHECK_PROBE_SECONDS:
        return None
    return (
        f"Probe tip: checks average ~{avg / 60:.1f} min with no --probe configured — add a fast (<15s) slice probe via "
        f"`climb.py budget {card['name']} --probe '<fast cmd>'` so broken or non-triggering edits fail fast."
    )


def race_warning(folder, card, log):
    """Nudge the agent to fan out parallel race lanes when checks average >= SLOW_CHECK_RACE_SECONDS."""
    if _list_lanes(folder):
        return None
    holdouts = [row for row in log if row.get("kind") == "holdout"]
    if bar_fully_reached(card, card["best"]["score"], holdouts, log):
        return None
    timed = [
        row["seconds"]
        for row in log
        if isinstance(row.get("seconds"), (int, float))
        and row["seconds"] > 0
        and not row.get("from_cache")
        and row.get("kind") in ("baseline", "step")
    ]
    if len(timed) < 2:
        return None
    avg = sum(timed) / len(timed)
    if avg < SLOW_CHECK_RACE_SECONDS:
        return None
    return (
        f"Race tip: checks average ~{avg / 60:.1f} min with no active race lanes — parallelize 2-3 orthogonal hypotheses via "
        f"`climb.py race start lane-a lane-b lane-c --name {card['name']}` (1 wall-clock check instead of 3)."
    )


_NET_FILE_RE = re.compile(
    r"(?:^|/)(?:[^/]*(?:search|crawl|fetch|http|client|router|proxy|relay|worker|scraper|registr|network)[^/]*)$",
    re.IGNORECASE,
)


def holdout_peak_regression_warning(card, holdouts):
    """Alert when latest holdout regressed materially below an earlier holdout peak."""
    scored = [h for h in (holdouts or []) if isinstance(h.get("score"), (int, float))]
    if len(scored) < 2:
        return None
    direction = card.get("direction") or "max"
    cur = float(scored[-1]["score"])
    peak_row = max(scored[:-1], key=lambda h: float(h["score"])) if direction == "max" else min(scored[:-1], key=lambda h: float(h["score"]))
    peak = float(peak_row["score"])
    drop = (peak - cur) if direction == "max" else (cur - peak)
    min_drop = max(3.0, 0.10 * max(1.0, abs(peak)))
    if drop < min_drop - 1e-9:
        return None
    why = peak_row.get("why") or "earlier run"
    return (
        f"HOLDOUT REGRESSION FROM PEAK WARNING: latest holdout ({number(cur)}) is {number(drop)} pts worse than "
        f"earlier peak ({number(peak)} at {why}) — stop tuning Dev/Val and diagnose what broke live/unseen performance since the peak."
    )


def cassette_blindness_warning(folder, files_changed, delta_summary):
    """Alert when a network/search/crawl edit gets zero-case-change while an HTTP/search cache is active."""
    if delta_summary != "zero-case-change" or not files_changed:
        return None
    net_files = [f for f in files_changed if _NET_FILE_RE.search(str(f))]
    if not net_files:
        return None
    has_cassette = (folder / hc_cassette.CASSETTE_FILE).is_file()
    if not has_cassette:
        try:
            data_dir = repo() / "data"
            if data_dir.is_dir():
                has_cassette = any(p.name.endswith("_eval_cache.db") or "http_cache" in p.name for p in data_dir.iterdir())
        except Exception:
            has_cassette = False
    if not has_cassette:
        return None
    return (
        f"CASSETTE BLINDNESS WARNING: edit touched network/search/crawl file(s) ({', '.join(net_files[:3])}) "
        "while an HTTP/search cache is active and produced zero-case-change — cached responses may have hidden your change. "
        f"Clear the relevant cache namespace (`climb.py cassette clear {folder.name}`) or test uncached before discarding."
    )


def architecture_mode_warning(card, log):
    """Alert when repeated --fix --accept-drop overrides show the greedy ratchet is fighting architecture work."""
    drops = [r for r in log if r.get("kind") == "step" and r.get("accepted_drop")]
    if len(drops) < 2:
        return None
    return (
        f"ARCHITECTURE-MODE WARNING: --fix --accept-drop has been used {len(drops)} times — the greedy score ratchet "
        "is fighting architectural/porting work. Pause hill-climbing, finish the architecture with normal commits + unit tests, "
        "and resume climb.py only when ready to tune."
    )


def _check_try_circuit_breakers(folder, card, log_before, steps, diff_lines, args):
    """Hard mechanical circuit breakers that pause broken climbs instead of burning hours."""
    if getattr(args, "force_override", False) or getattr(args, "fix", False):
        return
    # 1. Architecture-mode trap: >=2 --fix --accept-drop overrides
    drops = [r for r in steps if r.get("accepted_drop")]
    if len(drops) >= 2:
        raise Fail(
            f"REFUSED (ARCHITECTURE-MODE TRAP): --fix --accept-drop has been used {len(drops)} times — "
            "the greedy score ratchet is fighting architectural/porting work. Pause climb.py, finish the architecture "
            "with normal commits + unit tests, and run the check script as a plain benchmark "
            "(or pass --force-override to continue climbing)."
        )
    # 2. Holdout-peak collapse: latest holdout dropped >=15% and >=5 pts below earlier holdout peak
    win_holdouts = [h for h in _post_relock_holdouts(log_before) if isinstance(h.get("score"), (int, float))]
    if len(win_holdouts) >= 2:
        direction = card.get("direction") or "max"
        cur_h = float(win_holdouts[-1]["score"])
        peak_row = max(win_holdouts[:-1], key=lambda h: float(h["score"])) if direction == "max" else min(win_holdouts[:-1], key=lambda h: float(h["score"]))
        peak_h = float(peak_row["score"])
        drop_h = (peak_h - cur_h) if direction == "max" else (cur_h - peak_h)
        if drop_h >= max(5.0, 0.15 * max(1.0, abs(peak_h))) - 1e-9:
            why = peak_row.get("why") or "earlier run"
            raise Fail(
                f"REFUSED (HOLDOUT-PEAK COLLAPSE): latest holdout ({number(cur_h)}) is {number(drop_h)} pts worse than "
                f"earlier peak ({number(peak_h)} at {why}). Stop tuning Dev/Val — diagnose what broke live/unseen "
                "performance and run a fresh holdout (or pass --force-override)."
            )
    # 3. Cassette blindness loop: previous step got zero-case-change on network code with active cassette
    if (
        steps
        and steps[-1].get("cassette_blind")
        and not getattr(args, "no_cache", False)
        and os.environ.get("HILLCLIMB_NO_CACHE") != "1"
        and (folder / hc_cassette.CASSETTE_FILE).is_file()
    ):
        raise Fail(
            f"REFUSED (CASSETTE BLINDNESS): previous step {steps[-1]['step']} got zero-case-change while editing "
            f"network/search/crawl code with an active HTTP/search cache. Clear the cache (`climb.py cassette clear {card['name']}`) "
            "or run with `--no-cache` before trying again (or pass --force-override)."
        )
    # 4. Anti-bloat diff cap during a stall
    since = len(steps) - int(card.get("best", {}).get("step") or 0)
    if since >= 2 and diff_lines > STALL_MAX_DIFF_LINES and not getattr(args, "allow_large_diff", False):
        raise Fail(
            f"REFUSED (STALL DIFF CAP): uncommitted diff is {diff_lines} lines (> {STALL_MAX_DIFF_LINES}) after "
            f"{since} steps without gain. Split into 1 surgical hypothesis (<={MEGA_DIFF_LINES} lines) or exit "
            "hill-climb mode for architectural work (or pass --allow-large-diff)."
        )


def small_n_suitability_warning(folder, card):
    """Warn when a climb has <25 parsed cases at runs=1 (coarse granularity / high jitter risk)."""
    if int(card.get("runs") or 1) > 1:
        return None
    best_path = folder / "best.txt"
    if not best_path.is_file():
        return None
    cases = hc_diagnose.parse_case_outcomes(best_path.read_text(errors="replace"))
    n = len(cases)
    if n < 1 or n >= 25:
        return None
    pts_each = round(100.0 / n, 1)
    return (
        f"SUITABILITY WARNING (SMALL N={n}): each case is ~{pts_each} pts — if this check hits live APIs/web, "
        "network jitter can swamp real edits. Expand to >=30-50 frozen/offline cases for tuning, or run this check "
        "as a plain benchmark script instead of an auto-reverting hill climb."
    )


def noise_and_divergence_warnings(card, log):
    """Warn on unmeasured noise at runs=1 + select_on=val, or Dev↓ / Val↑ split divergence."""
    out = []
    if not card.get("val") or select_mode(card) != "val":
        return out
    steps = [row for row in log if row.get("kind") == "step"]
    if (
        int(card.get("runs") or 1) <= 1
        and card.get("noise_spread") is None
        and len(steps) >= 3
        and threshold(card.get("min_gain") or "0", card.get("baseline") or 0.0) <= 1e-12
    ):
        out.append(
            f"Noise tip: runs=1 with select_on=val and min_gain=0 — run `climb.py check-noise {card['name']}` "
            "to measure split jitter so variance does not poison best (or switch to --select-on min / raise --min-gain)."
        )
    direction = card.get("direction") or "max"
    def _better(a, b):
        return (a > b + 1e-9) if direction == "max" else (a < b - 1e-9)
    def _worse(a, b):
        return (a < b - 1e-9) if direction == "max" else (a > b + 1e-9)
    best_dev = card.get("best", {}).get("dev_score")
    best_val = card.get("best", {}).get("val_score")
    base_dev = card.get("dev_baseline")
    base_val = card.get("val_baseline")
    diverged = None
    if (
        isinstance(best_dev, (int, float))
        and isinstance(best_val, (int, float))
        and isinstance(base_dev, (int, float))
        and isinstance(base_val, (int, float))
        and _better(best_val, base_val)
        and _worse(best_dev, base_dev)
    ):
        diverged = (base_val, best_val, base_dev, best_dev)
    else:
        kept_both = [
            r for r in steps
            if r.get("result") == "kept"
            and isinstance(r.get("dev_score"), (int, float))
            and isinstance(r.get("val_score"), (int, float))
        ]
        if len(kept_both) >= 2:
            prev, cur = kept_both[-2], kept_both[-1]
            dev_drop = (prev["dev_score"] - cur["dev_score"]) if direction == "max" else (cur["dev_score"] - prev["dev_score"])
            min_drop = max(3.0, 0.05 * max(1.0, abs(prev["dev_score"])))
            if _better(cur["val_score"], prev["val_score"]) and dev_drop >= min_drop:
                diverged = (prev["val_score"], cur["val_score"], prev["dev_score"], cur["dev_score"])
    if diverged:
        v0, v1, d0, d1 = diverged
        out.append(
            f"SPLIT DIVERGENCE WARNING: val improved ({number(v0)} -> {number(v1)}) while dev regressed ({number(d0)} -> {number(d1)}) — "
            f"possible small-split jitter or winner's curse. Run `climb.py check-noise {card['name']}` or switch to `--select-on min`."
        )
    return out


def spark(values, direction):
    if len(values) < 2:
        return ""
    low, high = min(values), max(values)
    span = (high - low) or 1
    levels = [(value - low) / span for value in values]
    if direction == "min":
        levels = [1 - level for level in levels]
    return "".join(BARS[round(level * (len(BARS) - 1))] for level in levels)


def branch_behind_base(card):
    """Return how many commits the climb branch is behind its base branch (0 if up to date or unknown)."""
    branch = card.get("branch")
    base = card.get("base")
    if not branch or not base or branch == base:
        return 0
    out = git("rev-list", "--count", f"{branch}..{base}", check=False)
    try:
        return max(0, int(out))
    except ValueError:
        return 0


_THRASH_STOP_WORDS = frozenset({
    "step", "with", "from", "that", "this", "into", "only", "when", "after", "more", "less",
    "make", "using", "based", "check", "score", "expect", "expected", "improve", "improved",
    "increase", "reduce", "update", "updated", "change", "changed", "still", "also", "then",
    "than", "over", "under", "allow", "handle", "handling", "support", "avoid", "prevent",
    "better", "attempt", "retry", "fixed", "added", "keep", "kept", "pure", "case", "cases",
    "edit", "code", "file", "files", "test", "tests",
})
_NOISE_METRIC_KEYS = frozenset({
    "time", "sec", "secs", "seconds", "ms", "elapsed", "pid", "port", "saved", "live",
    "missing", "errors", "sample", "cases", "valid", "floor", "seed", "step", "w", "se",
    "ci", "bar", "target", "version", "http", "code", "status", "excluded_infra_invalid",
    "infra_invalid",
})
_TABULAR_SKIP_KEYS = frozenset({
    "total", "overall", "mean", "average", "avg", "median", "summary", "score", "valid",
    "ship", "integrity", "cassette", "check", "bar", "target", "baseline", "best", "step",
    "time", "elapsed",
})
_LOG_LINE_RE = re.compile(r"^(?:\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}|(?:INFO|DEBUG|WARNING|ERROR|TRACE)\b|\$\s)")
_KV_METRIC_RE = re.compile(r"(?<![A-Za-z0-9_./-])([A-Za-z][A-Za-z0-9_.-]{1,39})=([-+]?(?:\d+\.\d+|\d+))(?![A-Za-z0-9_.-])")
_TABULAR_ROW_RE = re.compile(r"^\s*([A-Za-z][A-Za-z0-9_.-]{2,47})(?:\s*[:|]\s*|\s{2,})([-+]?(?:\d+\.\d+|\d+))(?:\s*(?:%|\(\d+/\d+\)|ms|s))?(?:\s|$)")
_LEADING_ID_RE = re.compile(r"^\s*([A-Za-z][A-Za-z0-9_.-]{2,47})\s+")
_STARTER_NOTES_MARKERS = (
    "(profile misses before step 1)",
    "Record what worked, dead ends, and blockers every ~5 steps.",
)


def diff_stats(roots, base_root=None):
    """Return (relative_files[:10], total_changed_lines) for uncommitted edits across roots."""
    files = changed_files(roots, base_root=base_root)
    total = 0
    for path in roots:
        numstat = git("diff", "--numstat", "HEAD", cwd=path, check=False)
        for line in numstat.splitlines():
            parts = line.split("\t")
            if len(parts) < 3:
                continue
            added, removed = parts[0], parts[1]
            total += (int(added) if added.isdigit() else 1) + (int(removed) if removed.isdigit() else 1)
        for name in git("ls-files", "--others", "--exclude-standard", cwd=path, check=False).splitlines():
            target = path / name
            try:
                if target.is_file() and target.stat().st_size <= FILE_LIMIT:
                    total += len(target.read_text(errors="replace").splitlines())
            except OSError:
                pass
    return files[:10], total


def _idea_tokens(text):
    tokens = set()
    for word in re.findall(r"[a-z][a-z0-9]{3,}", (text or "").lower()):
        if word in _THRASH_STOP_WORDS or re.fullmatch(r"step\d*", word):
            continue
        tokens.add(word)
    return tokens


def _extract_case_metrics(text):
    """Extract format-agnostic metric/case key -> float mappings and non-log metric lines."""
    clean = ANSI.sub("", text or "")
    raw_kv = []
    tabular = {}
    metric_lines = []
    for raw_line in clean.splitlines():
        line = raw_line.rstrip("\r").split("\r")[-1]
        stripped = line.strip()
        if not stripped or _LOG_LINE_RE.match(stripped) or NUMBER.fullmatch(stripped):
            continue
        metric_lines.append(stripped)
        lead_match = _LEADING_ID_RE.match(line)
        lead_id = lead_match.group(1) if lead_match else None
        kvs = list(_KV_METRIC_RE.finditer(stripped))
        if kvs:
            for m in kvs:
                k, v_str = m.group(1), m.group(2)
                if k.lower() in _NOISE_METRIC_KEYS:
                    continue
                try:
                    raw_kv.append((k, lead_id, float(v_str)))
                except ValueError:
                    pass
        else:
            tm = _TABULAR_ROW_RE.match(line)
            if tm:
                k, v_str = tm.group(1), tm.group(2)
                if k.lower() not in _TABULAR_SKIP_KEYS and k.lower() not in _NOISE_METRIC_KEYS:
                    try:
                        tabular[k] = float(v_str)
                    except ValueError:
                        pass
    key_counts = {}
    for k, _, _ in raw_kv:
        key_counts[k] = key_counts.get(k, 0) + 1
    metrics = dict(tabular)
    for k, lead_id, val in raw_kv:
        if key_counts[k] > 1 and lead_id and lead_id.lower() not in _TABULAR_SKIP_KEYS and lead_id != k:
            metrics[f"{lead_id}.{k}"] = val
        else:
            metrics[k] = val
    return metrics, metric_lines


def diff_check_outputs(best_path, last_path, direction):
    """Compare best.txt and last.txt to expose per-case deltas, cancel-outs, or non-triggering edits."""
    try:
        if not best_path.exists() or not last_path.exists():
            return None, None
        best_text = best_path.read_text(errors="replace")[:FILE_LIMIT]
        last_text = last_path.read_text(errors="replace")[:FILE_LIMIT]
    except OSError:
        return None, None
    best_m, best_lines = _extract_case_metrics(best_text)
    last_m, last_lines = _extract_case_metrics(last_text)
    shared = [k for k in best_m if k in last_m]
    changed = []
    for k in shared:
        delta = last_m[k] - best_m[k]
        if abs(delta) > 1e-9:
            changed.append((k, best_m[k], last_m[k], delta))
    if changed:
        changed.sort(key=lambda item: (-abs(item[3]), item[0]))
        improved = [c for c in changed if (c[3] > 0 if direction == "max" else c[3] < 0)]
        regressed = [c for c in changed if (c[3] < 0 if direction == "max" else c[3] > 0)]
        parts = [f"{k} {number(old)} -> {number(new)} ({_signed_delta(d)})" for k, old, new, d in changed[:6]]
        more = f" (+{len(changed) - 6} more)" if len(changed) > 6 else ""
        summary = ", ".join(parts[:4])
        if improved and regressed:
            block = (
                f"CANCEL-OUT / TRADE-OFF: {', '.join(parts)}{more}\n"
                "  Some cases improved while others regressed/jittered — inspect regressions or run with --runs 2 / --paired."
            )
            return block, f"cancel-out: {summary}"
        return f"Case deltas: {', '.join(parts)}{more}", summary
    if len(shared) >= 2 or (best_lines and best_lines == last_lines):
        return (
            "ZERO-CASE-CHANGE: check output metrics were identical to best — your edit likely did not execute on any missed case. "
            "Prove it flips >=1 missed case in a fast targeted probe (--probe) before retrying.",
            "zero-case-change",
        )
    return None, None


def detect_thrash(steps, best_step):
    """Detect >=STALL consecutive undone/broke steps repeating the same hypothesis keywords or narrow file set."""
    tail_steps = [r for r in steps if r.get("step", 0) > best_step and r.get("result") != "kept"]
    if len(tail_steps) < STALL:
        return None
    recent = tail_steps[-STALL:]
    toks = [_idea_tokens(r.get("idea", "")) for r in recent]
    common_all = toks[0] & toks[1] & toks[2]
    def _jacc(a, b):
        union = a | b
        return (len(a & b) / len(union)) if union else 0.0
    j01, j12 = _jacc(toks[0], toks[1]), _jacc(toks[1], toks[2])
    file_sets = [frozenset(r.get("files") or []) for r in recent]
    same_files = all(file_sets) and len(set(file_sets)) == 1
    union_all = toks[0] | toks[1] | toks[2]
    freq2 = sorted(t for t in union_all if sum(t in s for s in toks) >= 2)
    if len(common_all) >= 2 or (j01 >= 0.30 and j12 >= 0.30) or (same_files and len(freq2) >= 1):
        terms = sorted(common_all) if common_all else freq2[:4]
        label = ", ".join(terms[:4]) if terms else ", ".join(sorted(file_sets[0])[:3])
        return {
            "streak": len(tail_steps),
            "terms": terms[:4],
            "same_files": same_files,
            "message": (
                f"THRASH DETECTED: last {STALL} undone steps repeat the same approach ({label}). "
                "STOP tweaking this hypothesis — log it under Dead Ends in notes.md, switch to the largest untouched "
                "failure bucket (or check for pending contract relock), or fan out 2-3 parallel lanes via "
                "`climb.py race start lane-a lane-b lane-c`."
            ),
        }
    return None


def notes_staleness(folder, steps):
    """Return how many steps have elapsed since notes.md was meaningfully updated."""
    if not steps:
        return 0
    notes_path = folder / "notes.md"
    if not notes_path.exists():
        return len(steps)
    try:
        mtime = int(notes_path.stat().st_mtime)
        text = notes_path.read_text(errors="replace")
    except OSError:
        return 0
    stale = 0
    for row in steps:
        t_str = row.get("time")
        if not t_str:
            continue
        try:
            ts = int(time.mktime(time.strptime(t_str, "%Y-%m-%d %H:%M:%S")))
        except ValueError:
            continue
        if ts > mtime:
            stale += 1
    if len(steps) >= NOTES_STALE_STEPS and any(marker in text for marker in _STARTER_NOTES_MARKERS):
        stale = max(stale, len(steps))
    return stale


def stall_and_notes_warnings(folder, card, steps):
    """Return actionable thrash, stall, and stale-notes warnings."""
    out = []
    full_log = rows(folder)
    holdouts = [row for row in full_log if row.get("kind") == "holdout"]
    if not bar_fully_reached(card, card["best"]["score"], holdouts, full_log):
        since = len(steps) - card["best"]["step"]
        thrash = detect_thrash(steps, card["best"]["step"])
        if thrash:
            out.append(thrash["message"])
        elif STALL <= since < PLATEAU:
            out.append(
                f"STALL: {since} steps without gain. Update notes.md Pareto table, pivot to the largest untouched "
                f"failure bucket (or check for pending contract relock), or fan out 2-3 parallel lanes via "
                f"`climb.py race start lane-a lane-b lane-c --name {card['name']}`."
            )
    stale_steps = notes_staleness(folder, steps)
    if stale_steps >= NOTES_STALE_STEPS:
        out.append(
            f"Notes warning: notes.md has not been updated in {stale_steps} step(s) — refresh Remaining Misses "
            "(Pareto) and Dead Ends so context compaction never resets progress."
        )
    return out


def cmd_status(args):
    folder = resolve(args.name)
    card = load(folder)
    log = rows(folder)
    steps = [row for row in log if row["kind"] == "step"]
    kept = [row for row in steps if row["result"] == "kept"]
    trail = [card["baseline"]] + [row["score"] for row in kept]
    since = len(steps) - card["best"]["step"]
    reviews = [row for row in log if row["kind"] == "review"]
    last_review = reviews[-1]["step"] if reviews else None
    stuck = len(reviews) >= 2 and reviews[-2]["step"] >= card["best"]["step"]
    timed = [row["seconds"] for row in log if "seconds" in row]
    print(f"Climb {card['name']} on {card['branch']}: {card['goal']}")
    print(f"Score {number(card['baseline'])} -> {number(card['best']['score'])} ({card['direction']})  {spark(trail, card['direction'])}")
    if card.get("val"):
        dev_b = card.get("dev_baseline")
        val_b = card.get("val_baseline")
        dev_cur = card["best"].get("dev_score")
        val_cur = card["best"].get("val_score")
        dev_part = f"dev {number(dev_b)} -> {number(dev_cur)}" if isinstance(dev_b, (int, float)) and isinstance(dev_cur, (int, float)) else ""
        val_part = f"val {number(val_b)} -> {number(val_cur)}" if isinstance(val_b, (int, float)) and isinstance(val_cur, (int, float)) else ""
        parts = ", ".join(p for p in (dev_part, val_part) if p)
        print(f"Splits: select_on={select_mode(card)}" + (f" | {parts}" if parts else ""))
    goal = "none" if card["target"] is None else f"{number(card['target'])}, then {card['after']}"
    ht_part = f" | Holdout bar {number(card['holdout_target'])}" if card.get("holdout_target") is not None else ""
    budget = f" of {card['max_steps']}" if card["max_steps"] else ""
    print(f"Bar {goal}{ht_part}. Steps {len(steps)}{budget}, kept {len(kept)}, {since} since the last gain.")
    limit = f" of {number(card['max_hours'])}" if card.get("max_hours") else ""
    pace = f", about {60 * hours(card) / len(steps):.1f} min a step" if steps else ""
    print(f"Time {hours(card):.1f}{limit} hours{pace}.")
    if timed:
        print(f"Check takes {sum(timed) / len(timed):.1f}s on average.")
    behind = branch_behind_base(card)
    if behind > 0:
        print(
            f"Branch warning: {card['branch']} is {behind} commit{'s' if behind != 1 else ''} behind "
            f"{card['base']} — merge or rebase {card['base']} before landing."
        )
    for row in log:
        if row["kind"] == "raise":
            print(f"Raised {row['why']}")
    holdouts = [row for row in log if row["kind"] == "holdout"]
    win_holdouts = _post_relock_holdouts(log)
    vb = _vault_budget_status(card)
    if vb is not None:
        th_lbl = " | Thresholdout ON" if card.get("thresholdout") else ""
        print(f"Vault budget: {vb[2]}/{vb[1]} queries remaining ({vb[0]} used){th_lbl}.")
    if holdouts:
        print("Holdout " + ", ".join(f"{number(row['score'])} ({row['why']})" for row in holdouts))
        warn = holdout_transfer_warning(card, win_holdouts) or low_transfer_warning(card, win_holdouts)
        if warn:
            print(warn)
        peak_warn = holdout_peak_regression_warning(card, win_holdouts)
        if peak_warn:
            print(peak_warn)
        traj = holdout_trajectory_introspection(card, win_holdouts)
        if traj["plateau_warning"]:
            print(traj["plateau_warning"])
        if traj["gap_widening_warning"]:
            print(traj["gap_widening_warning"])
        cp_warn = holdout_checkpoint_warning(card, log)
        if cp_warn:
            print(cp_warn)
    elif card.get("holdout") and not card.get("holdout_once"):
        print(f"Holdout baseline missing — do not inspect holdout files; run: climb.py holdout {card['name']} --why baseline")
    for row in log[-args.last:]:
        if row["kind"] == "step":
            score = number(row["score"]) if "score" in row else "-"
            note = "" if row["result"] == "kept" else f"  [{row['why']}]"
            print(f"  {row['step']:>4} {row['result']:<6} {score:>10}  {row['idea']}{note}")
        elif row["kind"] != "holdout":
            print(f"  ---- {row['kind']}: {row.get('why', number(row.get('score', 0)))}")
    if (folder / "pending-tree").exists():
        print(interrupted(folder))
    if (folder / "notes.md").exists():
        print("Notes:\n" + tail((folder / "notes.md").read_text(), 40))
    for warning in stall_and_notes_warnings(folder, card, steps):
        print(warning)
    p_warn = probe_warning(card, log)
    if p_warn:
        print(p_warn)
    r_warn = race_warning(folder, card, log)
    if r_warn:
        print(r_warn)
    for nw in noise_and_divergence_warnings(card, log):
        print(nw)
    peak_warn = holdout_peak_regression_warning(card, _post_relock_holdouts(log))
    if peak_warn:
        print(peak_warn)
    arch_mode_warn = architecture_mode_warning(card, log)
    if arch_mode_warn:
        print(arch_mode_warn)
    lanes = _list_lanes(folder)
    if lanes:
        parts = []
        for meta in lanes:
            st = _effective_lane_status(meta)
            sc = f" {number(meta['score'])}" if isinstance(meta.get("score"), (int, float)) else ""
            parts.append(f"{meta['lane']}={st}{sc}")
        print(f"Race lanes ({len(lanes)}): " + ", ".join(parts) + f"  (details: climb.py race status {card['name']})")
    size = folder_size(climbs_dir())
    if size > STATE_WARN:
        print(f"STORAGE: .hill-climb holds {size // 1_000_000} MB. Shrink or delete .hill-climb/{card['name']}/data/.")
    if bar_fully_reached(card, card["best"]["score"], holdouts, log):
        if card.get("holdout_target") is not None:
            print(f"BAR REACHED (selection + holdout bar {number(card['holdout_target'])} met). Then {card['after']}.")
        else:
            print(f"BAR REACHED. {'Check the holdout, then ' if card['holdout'] else 'Then '}{card['after']}.")
    else:
        if card["target"] is not None and reached(card, card["best"]["score"]) and _has_holdout_target(card) and not holdout_reached(card, holdouts, log):
            stale_n = kept_since_holdout(log)
            h_cur = (
                f"{number(holdouts[-1]['score'])} (stale: {stale_n} kept step(s) since holdout)"
                if holdouts and stale_n > 0
                else (number(holdouts[-1]["score"]) if holdouts else "not yet run")
            )
            print(
                f"SELECTION TARGET MET ({number(card['best']['score'])} meets {number(card['target'])}), "
                f"BUT HOLDOUT TARGET NOT MET ({h_cur} vs {_holdout_target_label(card)}). Keep generalizing."
            )
        if stuck:
            print("STUCK: two blocker reviews with no gain between them. Stop and report.")
        elif since >= PLATEAU and (last_review is None or len(steps) - last_review >= PLATEAU):
            print(f"PLATEAU: {since} steps with no gain. Do a blocker review, then log it with: climb.py review")


def cmd_holdout(args):
    folder = resolve(args.name)
    card = load(folder)
    if not card["holdout"]:
        raise Fail("This climb has no holdout check.")
    roots = checkouts(card)
    for path, branch in zip(roots, [card["branch"], *(extra["branch"] for extra in card.get("repos", []))]):
        if git("branch", "--show-current", cwd=path) != branch:
            raise Fail(f"Switch {path} to {branch} first.")
    prior_log_now = rows(folder)
    prior_hos = [r for r in prior_log_now if r.get("kind") == "holdout"]
    if any(git("diff", "--name-only", "HEAD", cwd=path) for path in roots):
        raise Fail("Working tree has uncommitted changes to tracked files. Commit or undo them before running holdout.")
    if (prior_hos or (args.why or "").strip().lower() != "baseline") and dirty(roots):
        raise Fail("Working tree has uncommitted or untracked files. Commit or clean them before running holdout.")
    reuse_verified = bool(getattr(args, "reuse_verified", False))
    if card.get("holdout_once") and prior_hos and not reuse_verified:
        raise Fail("Holdout was already read once for this --holdout-once climb.")
    _reset_run_log(folder / "running.log", f"● blind holdout running: {args.why} (aggregate-only — per-case output suppressed)")
    _set_running(folder, "holdout", phase="holdout", idea=args.why)
    try:
        score = run_holdout(folder, card, args.why, reuse_verified=reuse_verified)
        _append_run_log(folder / "running.log", f"✓ blind holdout finished: {number(score)}")
    finally:
        _clear_running(folder)
    log_after = rows(folder)
    holdouts = [row for row in log_after if row["kind"] == "holdout"]
    win_holdouts = _post_relock_holdouts(log_after)
    if card.get("holdout_target") is None and card.get("holdout_target_text") and holdouts:
        card["holdout_target"] = bar(card["holdout_target_text"], holdouts[0]["score"], card["direction"])
        save(folder, card)
    if len(win_holdouts) >= 2:
        h0 = win_holdouts[0]["score"]
        print(
            f"Holdout {number(h0)} -> {number(score)} ({_signed_delta(score - h0)}), "
            f"visible {number(card['baseline'])} -> {number(card['best']['score'])} ({_signed_delta(card['best']['score'] - card['baseline'])})."
        )
        warn = holdout_transfer_warning(card, win_holdouts) or low_transfer_warning(card, win_holdouts)
        if warn:
            print(warn)
        peak_warn = holdout_peak_regression_warning(card, win_holdouts)
        if peak_warn:
            print(peak_warn)
    else:
        print(f"Holdout {number(score)}, visible best {number(card['best']['score'])}.")
    vb = _vault_budget_status(card)
    if vb is not None:
        print(f"Vault budget: {vb[2]}/{vb[1]} queries remaining ({vb[0]} used).")
    if card.get("holdout_target") is not None:
        ht = card["holdout_target"]
        if bar_fully_reached(card, card["best"]["score"], holdouts, log_after):
            print(f"BAR REACHED: holdout {number(score)} meets holdout bar {number(ht)}. The card says: {card['after']}.")
        elif holdout_reached(card, holdouts, log_after):
            print(
                f"Holdout bar met ({number(score)} vs {number(ht)}), "
                f"selection bar still pending ({number(card['best']['score'])} vs {number(card['target'])})."
            )
        else:
            gap = (ht - score) if card["direction"] == "max" else (score - ht)
            print(f"Holdout bar NOT YET MET: {number(score)} vs {number(ht)} ({number(gap)} remaining).")


def cmd_raise(args):
    folder = resolve(args.name)
    card = load(folder)
    log_now = rows(folder)
    holdouts = [row for row in log_now if row["kind"] == "holdout"]
    if not bar_fully_reached(card, card["best"]["score"], holdouts, log_now):
        raise Fail("Reach the current bar before you raise it.")
    old = card["target"]
    card["target"] = bar(args.target, card["best"]["score"], card["direction"])
    card["target_text"] = number(card["target"])
    if reached(card, card["best"]["score"]):
        raise Fail("The new bar is already met. Pick a harder one.")
    old_label = number(old) if old is not None else "none"
    save(folder, card)
    append(folder, {"kind": "raise", "why": f"bar {old_label} -> {number(card['target'])}: {args.why}"})
    print(f"Bar raised to {number(card['target'])}.")


def cmd_relock(args):
    folder = resolve(args.name)
    card = load(folder)
    if not card["lock"]:
        raise Fail("This climb locks no files.")
    roots = checkouts(card)
    for path, branch in zip(roots, [card["branch"], *(extra["branch"] for extra in card.get("repos", []))]):
        if git("branch", "--show-current", cwd=path) != branch:
            raise Fail(f"Switch {path} to {branch} first.")
    stray = outside(changed_files(roots), card["lock"])
    if stray:
        raise Fail("Relock changes only the locked check files. Undo or try these first: " + ", ".join(stray[:5]))
    relocked_files, relock_lines = diff_stats(roots)
    prev_score = card["best"]["score"]
    cache_path = folder / "candidate-cache.json"
    guard_env = _cache_env(folder, uuid.uuid4().hex)
    measure_env = _cache_env(folder, uuid.uuid4().hex)
    _set_running(folder, "relock", phase="guards", idea=args.why)
    val_score = None
    objectives = card.get("objectives")
    relock_meta = {}
    relock_values = None
    try:
        failed = failing_guards(card["guards"], card["timeout"], env=guard_env)
        if failed:
            raise Fail(f"A guard fails with the changed check: {failed[0]}\n{failed[1]}")
        _set_running(folder, "relock", phase="check", idea=args.why)
        dev_score, _, _ = measure(
            card["check"], card["runs"], card["timeout"], folder / "last.txt",
            card["score"], score_mode(card), env=measure_env, meta_out=relock_meta, objectives=objectives,
        )
        if objectives:
            relock_values = relock_meta.get("objective_values") or {}
            prev_p = hc_pareto.load_pareto(folder)
            if (
                prev_p is not None
                and isinstance(prev_p.get("reference"), dict)
                and [o.get("name") for o in (prev_p.get("objectives") or [])] == [o["name"] for o in objectives]
            ):
                hv_rel = float(hc_pareto.compute_hypervolume([relock_values], prev_p["reference"], prev_p.get("scales") or {}, objectives))
                preview_p = {
                    **prev_p,
                    "frontier": [{"step": 0, "values": relock_values, "commit": "", "tree": "", "idea": f"relock: {args.why[:80]}"}],
                    "hypervolume": hv_rel,
                }
            else:
                preview_p = hc_pareto.init_pareto_state(objectives, relock_values, commit="", tree="", idea=f"relock: {args.why[:80]}")
            dev_score = float(preview_p["hypervolume"])
        relock_val_raw = {}
        if card.get("val"):
            _set_running(folder, "relock", phase="val", idea=args.why)
            val_score, _ = measure_val(card, pstate=preview_p if objectives else None, raw_out=relock_val_raw)
        score = select_score(card, dev_score, val_score)
        if (folder / "last.txt").exists():
            shutil.copyfile(folder / "last.txt", folder / "best.txt")
        if relock_val_raw.get("text"):
            hashed_val = _hashed_val_case_lines(relock_val_raw["text"])
            if hashed_val:
                (folder / ".val-scores.txt").write_text(hashed_val, encoding="utf-8")
        commit(roots, f"climb({card['name']}): fix the check\n\n{args.why}")
    finally:
        cache_path.unlink(missing_ok=True)
        _clear_running(folder)
    new_head = git("rev-parse", "HEAD")
    cur_step = len([r for r in rows(folder) if r["kind"] == "step"])
    if objectives and relock_values is not None:
        new_tree = git("rev-parse", "HEAD^{tree}")
        prev_p = hc_pareto.load_pareto(folder)
        if (
            prev_p is not None
            and isinstance(prev_p.get("reference"), dict)
            and [o.get("name") for o in (prev_p.get("objectives") or [])] == [o["name"] for o in objectives]
        ):
            hv_rel = float(hc_pareto.compute_hypervolume([relock_values], prev_p["reference"], prev_p.get("scales") or {}, objectives))
            new_p = {
                **prev_p,
                "frontier": [{"step": cur_step, "values": relock_values, "commit": new_head, "tree": new_tree, "idea": f"relock: {args.why[:80]}"}],
                "hypervolume": hv_rel,
            }
        else:
            new_p = hc_pareto.init_pareto_state(
                objectives, relock_values, commit=new_head, tree=new_tree, idea=f"relock: {args.why[:80]}",
            )
            if new_p.get("frontier"):
                new_p["frontier"][0]["step"] = cur_step
        hc_pareto.save_pareto(folder, new_p)
        git("update-ref", f"refs/hillclimb/{card['name']}/pareto/step-{cur_step}", new_head)
        if (folder / "best.txt").is_file():
            f_dir = folder / "frontier_outputs"
            f_dir.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(folder / "best.txt", f_dir / f"step-{cur_step}.txt")
        dev_score = float(new_p["hypervolume"])
        score = select_score(card, dev_score, val_score)
    card["fingerprint"] = fingerprint(card["lock"])
    best_obj = {"score": score, "commit": new_head, "step": cur_step}
    if val_score is not None:
        best_obj["dev_score"] = dev_score
        best_obj["val_score"] = val_score
    if relock_values is not None:
        best_obj["values"] = relock_values
    card["best"] = best_obj
    save(folder, card)
    entry = {"kind": "relock", "why": args.why, "score": score, "prev_score": prev_score, "commit": new_head}
    if val_score is not None:
        entry["dev_score"] = dev_score
        entry["val_score"] = val_score
    if relocked_files:
        entry["files"] = relocked_files
    if relock_lines > 0:
        entry["diff_lines"] = relock_lines
    append(folder, entry)
    print(
        f"Check relocked. New best {number(score)} (was {number(prev_score)}){_split_tag(card, dev_score, val_score)} measured with the changed check "
        f"({len(relocked_files)} locked file(s), {relock_lines} changed line(s))."
    )
    print(
        "Relock Anti-Goodhart Checklist:\n"
        "  1. Every contract qualifier ('only when X', 'clearly labeled as Y') is enforced in the locked check, export, and selftest.\n"
        "  2. Primary vs. fallback/secondary paths are printed separately so shortcuts cannot mask primary regressions.\n"
        f"  3. Run `climb.py audit {card['name']}` and a fresh-context Adversarial Win Audit before claiming the bar."
    )
    print(save_kit(folder, card))


def cmd_check_noise(args):
    folder = resolve(args.name)
    card = load(folder)
    if args.runs < 2:
        raise Fail("--runs must be at least 2 to measure noise")
    if dirty(checkouts(card)):
        raise Fail("Commit or undo uncommitted edits first so noise is measured on clean HEAD.")
    scores = []
    durations = []
    metric_maps = []
    cache_path = folder / "candidate-cache.json"
    tmp_out = folder / "noise-last.txt"
    objectives = card.get("objectives")
    pstate = hc_pareto.load_pareto(folder) if objectives else None
    try:
        for idx in range(args.runs):
            env = _cache_env(folder, uuid.uuid4().hex)
            nmeta = {}
            score, _, sec = measure(
                card["check"], 1, card["timeout"], tmp_out, card["score"], score_mode(card),
                env=env, meta_out=nmeta, objectives=objectives,
            )
            if objectives:
                vec = nmeta.get("objective_values") or {}
                if pstate is not None:
                    score = float(hc_pareto.compute_hypervolume([vec], pstate["reference"], pstate.get("scales") or {}, objectives))
                m = {str(k): float(v) for k, v in vec.items()}
            else:
                try:
                    m, _ = _extract_case_metrics(tmp_out.read_text(errors="replace")[:FILE_LIMIT])
                except OSError:
                    m = {}
            scores.append(score)
            durations.append(sec)
            metric_maps.append(m)
    finally:
        cache_path.unlink(missing_ok=True)
        tmp_out.unlink(missing_ok=True)
    low, high = min(scores), max(scores)
    spread = high - low
    stdev = statistics.stdev(scores) if len(scores) >= 2 else 0.0
    need = threshold(card["min_gain"], card["best"]["score"])
    jitter_keys = []
    if metric_maps:
        base_m = metric_maps[0]
        for k, v0 in base_m.items():
            vals = [m[k] for m in metric_maps if k in m]
            if len(vals) >= 2 and (max(vals) - min(vals)) > 1e-9:
                jitter_keys.append((k, max(vals) - min(vals)))
        jitter_keys.sort(key=lambda item: (-item[1], item[0]))
    runs_str = ", ".join(number(s) for s in scores)
    print(f"Noise check for {card['name']} ({args.runs} identical runs on clean HEAD): [{runs_str}]")
    print(f"Spread {number(spread)} (stdev {number(stdev)}), avg {sum(durations) / len(durations):.1f}s, current min_gain {number(need)}, card runs={card['runs']}.")
    if jitter_keys:
        j_str = ", ".join(f"{k} (±{number(sp)})" for k, sp in jitter_keys[:6])
        print(f"Jittering sub-metrics: {j_str}")
    if spread <= 1e-9 and not jitter_keys:
        print("DETERMINISTIC: 0 spread across identical-code runs.")
    elif spread >= need or (spread > 1e-9 and card["runs"] == 1):
        rec_gain = max(spread * 1.5, need)
        print(
            f"NOISE WARNING: check spread ({number(spread)}) is >= min_gain ({number(need)}) or non-zero at runs=1. "
            f"Freeze/cache nondeterministic calls, raise --min-gain above {number(rec_gain)}, or use --runs 3 / --paired."
        )
    else:
        print(f"ACCEPTABLE NOISE: spread ({number(spread)}) is below min_gain ({number(need)}), though sub-metrics shifted.")
    card["noise_spread"] = round(spread, 6)
    save(folder, card)


def cmd_audit(args):
    folder = resolve(args.name)
    card = load(folder)
    log = rows(folder)
    steps = [row for row in log if row["kind"] == "step"]
    kept = [row for row in steps if row["result"] == "kept"]
    relocks = [row for row in log if row["kind"] == "relock"]
    holdouts = [row for row in log if row["kind"] == "holdout"]
    win_holdouts = _post_relock_holdouts(log)
    leaks = scan_case_id_leaks(card, folder)
    behind = branch_behind_base(card)
    stale_notes = notes_staleness(folder, steps)
    since_h = kept_since_holdout(log)
    min_transfer = getattr(args, "min_transfer", LOW_TRANSFER_RATIO)
    overfit_warn = holdout_transfer_warning(card, win_holdouts)
    low_tr_warn = low_transfer_warning(card, win_holdouts, min_ratio=min_transfer)
    cp_warn = holdout_checkpoint_warning(card, log)
    p_warn = probe_warning(card, log)
    r_warn = race_warning(folder, card, log)
    noise_warns = noise_and_divergence_warnings(card, log)
    peak_warn = holdout_peak_regression_warning(card, win_holdouts)
    arch_mode_warn = architecture_mode_warning(card, log)
    thrash = detect_thrash(steps, card["best"]["step"])
    cancel_outs = sum(1 for r in steps if str(r.get("delta_summary") or "").startswith("cancel-out:"))
    zero_changes = sum(1 for r in steps if r.get("delta_summary") == "zero-case-change")
    kept_diffs = [r["diff_lines"] for r in kept if isinstance(r.get("diff_lines"), int) and r["diff_lines"] > 0]
    bundled_kept = sum(1 for d in kept_diffs if d >= MEGA_DIFF_LINES)
    median_kept_diff = int(statistics.median(kept_diffs)) if kept_diffs else None
    gen_stats = audit_diff_generalization(card)
    density = audit_codebase_heuristic_density(gen_stats.get("touched_prod_files"))
    trajectory = holdout_trajectory_introspection(card, win_holdouts)
    start_commit = card.get("start_commit")
    diff_stat = git("diff", "--stat", f"{start_commit}..HEAD", check=False) if start_commit else ""

    dev_delta = card["best"]["score"] - card["baseline"]
    dev_gain = dev_delta if card["direction"] == "max" else -dev_delta
    h_delta = (win_holdouts[-1]["score"] - win_holdouts[0]["score"]) if len(win_holdouts) >= 2 else None
    h_gain = (h_delta if card["direction"] == "max" else -h_delta) if h_delta is not None else None
    win_dev_gain = dev_gain
    if len(win_holdouts) >= 2:
        v0 = win_holdouts[0].get("visible")
        v1 = win_holdouts[-1].get("visible")
        if isinstance(v0, (int, float)) and isinstance(v1, (int, float)) and abs(v1 - v0) > 1e-9:
            win_dev_gain = (v1 - v0) if card["direction"] == "max" else (v0 - v1)
    transfer_ratio = _normalized_transfer_ratio(card, win_holdouts, win_dev_gain, h_gain)
    bloat_warn = None
    if (
        transfer_ratio is not None
        and transfer_ratio < 0.40
        and (gen_stats["added_regexes"] >= 12 or gen_stats["added_prod_lines"] >= 1200)
    ):
        bloat_warn = (
            f"NARROW HEURISTIC BLOAT WARNING: added {gen_stats['added_prod_lines']} prod lines and "
            f"{gen_stats['added_regexes']} regex pattern(s) across {gen_stats['prod_files']} file(s) while only "
            f"{round(transfer_ratio * 100)}% of visible gain transferred to blind holdout — prune category-specific "
            "rules and generalize the underlying mechanism."
        )

    plateau_warn = trajectory["plateau_warning"]
    gap_warn = trajectory["gap_widening_warning"]
    has_divergence = bool(
        overfit_warn
        or low_tr_warn
        or bloat_warn
        or plateau_warn
        or gap_warn
        or (transfer_ratio is not None and transfer_ratio < 0.50 and len(holdouts) >= 2)
    )
    accretion_warn = None
    if (
        has_divergence
        and (density["touched_prod_total_lines"] >= 5000 or density["touched_prod_total_regexes"] >= 150)
    ):
        heavy_desc = ", ".join(
            f"{item['file']} ({item['lines']} LOC / {item['regexes']} regexes)"
            for item in density["heavy_files"]
        )
        accretion_warn = (
            f"LEGACY HEURISTIC ACCRETION WARNING: touched production files already total "
            f"{density['touched_prod_total_lines']} LOC and {density['touched_prod_total_regexes']} regexes "
            f"(heaviest: {heavy_desc}). Diff-only checks hide pre-existing Dev-split privilege — ablate legacy "
            "heuristics or invert static rules into runtime compilation."
        )
    introspection_actions = move37_introspection_actions(card, trajectory, density, has_divergence=has_divergence)

    ht_unmet_warn = None
    has_ht = _has_holdout_target(card)
    ht_met_now = holdout_reached(card, holdouts, log) if has_ht else None
    if has_ht and not ht_met_now:
        if holdouts and since_h > 0:
            h_cur = f"{number(holdouts[-1]['score'])} (stale: {since_h} kept step(s) since holdout)"
        else:
            h_cur = number(holdouts[-1]["score"]) if holdouts else "not yet run"
        ht_label = number(card["holdout_target"]) if card.get("holdout_target") is not None else str(card.get("holdout_target_text"))
        ht_unmet_warn = (
            f"HOLDOUT TARGET NOT MET: blind holdout is {h_cur} vs --holdout-target {ht_label} — "
            "cannot claim victory until fresh blind holdout on current HEAD meets its target."
        )

    head_sha = git("rev-parse", "HEAD")
    head_mismatch_warn = None
    best_commit = card.get("best", {}).get("commit")
    if best_commit and head_sha != best_commit:
        head_mismatch_warn = (
            f"UNVERIFIED COMMIT WARNING: HEAD ({head_sha[:8]}) does not match last verified climb commit ({best_commit[:8]})."
        )

    lock_warn = None
    if card.get("lock"):
        try:
            if fingerprint(card["lock"]) != card.get("fingerprint"):
                lock_warn = "LOCKED FILES MODIFIED: locked check/eval files do not match the card fingerprint (run relock or restore)."
        except Fail as exc:
            lock_warn = f"LOCKED FILES MODIFIED: {exc}"

    dirty_warn = (
        "DIRTY WORKING TREE WARNING: uncommitted changes exist in the checkout; commit via `climb.py try` or discard before shipping."
        if dirty(checkouts(card))
        else None
    )

    rec_err = _verify_all_vault_receipts(card, holdouts, head_sha, since_h)
    receipt_warn = f"HOLDOUT RECEIPT SIGNATURE INVALID: {rec_err}." if rec_err else None

    stale_relock_warn = (
        f"STALE POST-RELOCK HOLDOUT WARNING: locked check was relocked after the last blind holdout — "
        f"run: climb.py holdout {card['name']} --why post-relock before claiming victory."
        if _has_stale_post_relock_holdout(card, log)
        else None
    )
    stale_bar_holdout_warn = (
        f"STALE HOLDOUT AT BAR WARNING: selection bar is met but blind holdout has not verified current HEAD "
        f"({since_h} kept step(s) since holdout) — run: climb.py holdout {card['name']} --why final."
        if (
            card.get("holdout")
            and not has_ht
            and not stale_relock_warn
            and card.get("target") is not None
            and reached(card, card["best"]["score"])
            and (not holdouts or since_h > 0)
        )
        else None
    )

    findings = []
    if head_mismatch_warn:
        findings.append(head_mismatch_warn)
    if lock_warn:
        findings.append(lock_warn)
    if dirty_warn:
        findings.append(dirty_warn)
    if receipt_warn:
        findings.append(receipt_warn)
    if stale_relock_warn:
        findings.append(stale_relock_warn)
    if stale_bar_holdout_warn:
        findings.append(stale_bar_holdout_warn)
    if leaks:
        findings.append(f"CASE-ID LEAK WARNING: {len(leaks)} benchmark identifier(s) found in added production string literals.")
    if ht_unmet_warn:
        findings.append(ht_unmet_warn)
    if overfit_warn:
        findings.append(overfit_warn)
    elif low_tr_warn:
        findings.append(low_tr_warn)
    if bloat_warn:
        findings.append(bloat_warn)
    if plateau_warn:
        findings.append(plateau_warn)
    if gap_warn:
        findings.append(gap_warn)
    if accretion_warn:
        findings.append(accretion_warn)
    if cp_warn:
        findings.append(cp_warn)
    if card.get("holdout") and not holdouts and not card.get("holdout_once"):
        findings.append(f"Holdout baseline missing — run: climb.py holdout {card['name']} --why baseline")
    if relocks:
        findings.append(
            f"Relock audit needed: locked check files were modified {len(relocks)} time(s) — verify every contract qualifier "
            "and primary-vs-fallback reporting is enforced."
        )
    if bundled_kept >= 3 or (median_kept_diff is not None and median_kept_diff >= MEGA_DIFF_LINES):
        findings.append(
            f"Bundled diffs: {bundled_kept}/{len(kept)} kept step(s) exceeded {MEGA_DIFF_LINES} lines "
            f"(median {median_kept_diff}) — audit each hypothesis separately for narrow overfitting."
        )
    if p_warn:
        findings.append(p_warn)
    if behind > 0:
        findings.append(f"Branch warning: {card['branch']} is {behind} commit(s) behind {card['base']}.")
    if stale_notes >= NOTES_STALE_STEPS:
        findings.append(f"Notes warning: notes.md has not been updated in {stale_notes} step(s).")
    if thrash:
        findings.append(thrash["message"])

    report = {
        "name": card["name"],
        "branch": card.get("branch"),
        "base": card.get("base"),
        "baseline": card["baseline"],
        "best": card["best"]["score"],
        "target": card.get("target"),
        "holdout_target": card.get("holdout_target"),
        "holdout_target_met": ht_met_now,
        "select_on": select_mode(card),
        "has_val": bool(card.get("val")),
        "direction": card["direction"],
        "steps": len(steps),
        "kept": len(kept),
        "relocks": [
            {
                "time": r.get("time"),
                "why": r.get("why"),
                "prev_score": r.get("prev_score"),
                "score": r.get("score"),
                "files": r.get("files") or [],
                "diff_lines": r.get("diff_lines"),
                "commit": r.get("commit"),
            }
            for r in relocks
        ],
        "holdouts": [{"score": h.get("score"), "why": h.get("why")} for h in holdouts],
        "kept_since_holdout": since_h,
        "transfer_ratio": transfer_ratio,
        "low_transfer_warning": low_tr_warn,
        "heuristic_bloat_warning": bloat_warn,
        "holdout_plateau_warning": plateau_warn,
        "gap_widening_warning": gap_warn,
        "legacy_accretion_warning": accretion_warn,
        "holdout_target_warning": ht_unmet_warn,
        "added_prod_lines": gen_stats["added_prod_lines"],
        "added_regexes": gen_stats["added_regexes"],
        "codebase_density": density,
        "holdout_trajectory": trajectory["checkpoints"],
        "gap": {
            "start": trajectory["start_gap"],
            "current": trajectory["current_gap"],
            "delta": trajectory["gap_delta"],
        },
        "introspection_actions": introspection_actions,
        "probe_warning": p_warn,
        "race_warning": r_warn,
        "noise_warnings": noise_warns,
        "holdout_peak_regression_warning": peak_warn,
        "architecture_mode_warning": arch_mode_warn,
        "case_id_leaks": leaks,
        "cancel_out_steps": cancel_outs,
        "zero_case_change_steps": zero_changes,
        "bundled_kept_steps": bundled_kept,
        "median_kept_diff_lines": median_kept_diff,
        "behind_base": behind,
        "notes_stale_steps": stale_notes,
        "findings": findings,
        "clean": len(findings) == 0,
    }
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(f"Audit {card['name']} on {card.get('branch')} ({number(card['baseline'])} -> {number(card['best']['score'])}, {len(kept)}/{len(steps)} kept)")
        if card.get("val"):
            print(f"Selection split: select_on={select_mode(card)} (blind --val enabled)")
        if holdouts:
            tr_text = f", transfer_ratio={transfer_ratio:.2f}" if transfer_ratio is not None else ""
            ht_text = f", holdout_target={number(card['holdout_target'])} ({'MET' if ht_met_now else 'UNMET'})" if card.get("holdout_target") is not None else ""
            h_text = ", ".join(f"{number(h['score'])} ({h['why']})" for h in holdouts)
            print(f"Holdout: {h_text} | kept_since_holdout={since_h}{tr_text}{ht_text}")
        elif card.get("holdout"):
            ht_text = f" | holdout_target={number(card['holdout_target'])} (UNMET)" if card.get("holdout_target") is not None else ""
            print(f"Holdout: configured, 0 runs recorded | kept_since_holdout={since_h}{ht_text}")
        else:
            print("Holdout: none configured (visible-only)")
        print(
            f"Relocks: {len(relocks)} | Case-ID leak hits: {len(leaks)} | Added prod: +{gen_stats['added_prod_lines']} LOC / {gen_stats['added_regexes']} regexes | "
            f"Touched prod total: {density['touched_prod_total_lines']} LOC / {density['touched_prod_total_regexes']} regexes | "
            f"Cancel-outs: {cancel_outs} | Behind base: {behind}"
        )
        if len(trajectory["checkpoints"]) >= 2:
            print("Holdout transfer trajectory:")
            for cp in trajectory["checkpoints"]:
                if cp["index"] == 0:
                    seg_str = "baseline"
                elif cp["seg_transfer"] is not None:
                    seg_str = f"seg {round(cp['seg_transfer'] * 100)}%"
                else:
                    seg_str = "seg n/a"
                cum_str = f"cum {round(cp['cum_transfer'] * 100)}%" if cp["cum_transfer"] is not None else "-"
                print(
                    f"  #{cp['index']} visible={number(cp['visible'])} holdout={number(cp['holdout'])} "
                    f"gap={number(cp['gap'])} ({seg_str}, {cum_str})  {cp['why'][:72]}"
                )
        for r in relocks:
            files_s = ", ".join(r.get("files") or []) or "(files not recorded)"
            print(f"  relock: {r.get('why')} [{files_s}]")
        for hit in leaks[:10]:
            print(f"  LEAK: {hit['file']} matched case id {hit['identifier']!r} in {hit['literal']!r}")
        if diff_stat:
            last_stat = diff_stat.splitlines()[-1].strip()
            print(f"Diff vs start: {last_stat}")
        if findings:
            print(f"AUDIT WARNINGS ({len(findings)}):")
            for f in findings:
                print(f"  - {f}")
        else:
            print("AUDIT CLEAN: no automated integrity, leak, overfit, or hygiene warnings.")
        if introspection_actions:
            print("MOVE-37 GENERALIZATION INTROSPECTION (recommended diagnostics before more Dev tuning):")
            for idx, act in enumerate(introspection_actions, 1):
                print(f"  {idx}. {act}")
        print("Next: run a fresh-context Adversarial Win Audit (read-only research subagent) verifying cross-category generalization against every outcome criterion before confirming or merging.")
    allow_low = getattr(args, "allow_low_transfer", False)
    if args.strict and (head_mismatch_warn or lock_warn or dirty_warn or receipt_warn or stale_relock_warn or stale_bar_holdout_warn or leaks or ht_unmet_warn or overfit_warn or (not allow_low and (low_tr_warn or bloat_warn or plateau_warn))):
        raise Fail(
            "Strict audit failed: resolve case-ID leaks, unmet holdout target, overfit, low-transfer, holdout-plateau, or narrow-heuristic bloat warnings before shipping "
            "(or pass --allow-low-transfer only after explicit human sign-off)."
        )


def cmd_budget(args):
    folder = resolve(args.name)
    card = load(folder)
    changes = []
    if args.off:
        card["max_hours"] = card["max_steps"] = None
    if args.hours:
        card["max_hours"] = round(hours(card) + args.hours, 2)
    if args.steps:
        card["max_steps"] = len([row for row in rows(folder) if row["kind"] == "step"]) + args.steps
    if getattr(args, "probe", None) is not None:
        probe_val = args.probe.strip() or None
        card["probe"] = probe_val
        changes.append(f"probe={'none' if probe_val is None else probe_val}")
    if getattr(args, "probe_target", None) is not None:
        raw_pt = str(args.probe_target).strip()
        if not raw_pt or raw_pt.lower() == "none":
            card["probe_target"] = None
            changes.append("probe_target=none")
        else:
            card["probe_target"] = float(raw_pt)
            changes.append(f"probe_target={number(card['probe_target'])}")
    if getattr(args, "holdout_every", None) is not None:
        if args.holdout_every < 0:
            raise Fail("--holdout-every must be >= 0 (0 disables automatic checkpoints)")
        card["holdout_every"] = args.holdout_every if args.holdout_every >= 1 else None
        changes.append(f"holdout_every={card['holdout_every'] or 'manual'}")
    if getattr(args, "holdout_target", None) is not None:
        raw_ht = args.holdout_target.strip()
        if not raw_ht or raw_ht.lower() == "none":
            card["holdout_target"] = None
            card["holdout_target_text"] = None
            changes.append("holdout_target=none")
        else:
            if not card.get("holdout"):
                raise Fail("--holdout-target requires --holdout on this climb")
            if raw_ht.endswith("x"):
                holdouts = [row for row in rows(folder) if row["kind"] == "holdout"]
                if not holdouts:
                    raise Fail("A relative --holdout-target like 2x requires an existing holdout baseline; pass an absolute number.")
                ht_val = bar(raw_ht, holdouts[0]["score"], card["direction"])
            else:
                ht_val = bar(raw_ht, 1.0, card["direction"])
            card["holdout_target"] = ht_val
            card["holdout_target_text"] = raw_ht
            changes.append(f"holdout_target={number(ht_val)}")
    if getattr(args, "holdout_budget", None) is not None:
        if not card.get("holdout"):
            raise Fail("--holdout-budget requires --holdout on this climb")
        if args.holdout_budget < 1:
            raise Fail("--holdout-budget must be a positive integer >= 1")
        if _vault_dir_for(card) is None:
            prior_unvaulted = len([r for r in rows(folder) if r.get("kind") == "holdout" and not r.get("receipt")])
            if prior_unvaulted > 0 and card.get("vault_enabled_after_holdouts") is None:
                card["vault_enabled_after_holdouts"] = prior_unvaulted
        card["holdout_budget"] = int(args.holdout_budget)
        changes.append(f"holdout_budget={card['holdout_budget']}")
    if getattr(args, "race_clone", None) is not None:
        cleaned = [p.strip().rstrip("/") for p in args.race_clone if p.strip()]
        card["race_clone"] = cleaned or None
        changes.append(f"race_clone={','.join(cleaned) if cleaned else 'none'}")
    if getattr(args, "race_link", None) is not None:
        cleaned = [p.strip().rstrip("/") for p in args.race_link if p.strip()]
        card["race_link"] = cleaned or None
        changes.append(f"race_link={','.join(cleaned) if cleaned else 'none'}")
    if getattr(args, "race_exclude", None) is not None:
        cleaned = [p.strip() for p in args.race_exclude if p.strip()]
        card["race_exclude"] = cleaned or None
        changes.append(f"race_exclude={','.join(cleaned) if cleaned else 'none'}")
    if getattr(args, "serial_splits", False):
        card["serial_splits"] = True
        changes.append("serial_splits=true")
    elif getattr(args, "parallel_splits", False):
        card["serial_splits"] = False
        changes.append("serial_splits=false")
    save(folder, card)
    limits = [f"{number(card['max_hours'])} hours" if card.get("max_hours") else "",
              f"{card['max_steps']} steps" if card["max_steps"] else ""]
    limit_text = " and ".join(item for item in limits if item) or "no limit"
    if args.off or args.hours or args.steps or not changes:
        changes.insert(0, limit_text)
    text = "; ".join(changes)
    append(folder, {"kind": "budget", "why": text})
    print(f"Budget/rig updated: {text}.")


def cmd_review(args):
    folder = resolve(args.name)
    card = load(folder)
    log = rows(folder)
    steps = [row for row in log if row["kind"] == "step"]
    reviews = [row for row in log if row["kind"] == "review"]
    since = len(steps) - card["best"]["step"]
    last_review = reviews[-1]["step"] if reviews else None
    since_review = len(steps) - last_review if last_review is not None else len(steps)
    skeptic = (args.skeptic or "").strip()

    if not args.force and (since < PLATEAU or (last_review is not None and since_review < PLATEAU)):
        raise Fail(
            f"Too early for a blocker review: {since} step(s) since last gain "
            f"(plateau requires {PLATEAU} steps without gain). Keep climbing from first principles, "
            f"or if a human asked to stop early, pass --force --skeptic \"<fresh-context audit findings>\"."
        )

    if _EXCUSE_CLAIM_RE.search(args.found) and len(skeptic) < 20:
        raise Fail(
            "Cannot declare a ceiling, impossibility, or external/vendor blocker without an independent "
            "first-principles audit. Spawn a fresh-context skeptic subagent (ignoring prior notes.md) to inspect "
            "raw inputs/queries, raw uncached upstream responses, and official docs on >=3 missed cases, "
            "then re-run with --skeptic \"<concrete raw-evidence disproof summary>\"."
        )

    if args.skeptic is not None and len(skeptic) < 20:
        raise Fail("--skeptic must summarize concrete raw-evidence checks (at least 20 chars).")

    entry = {"kind": "review", "step": len(steps), "why": args.found}
    if skeptic:
        entry["skeptic"] = skeptic
    append(folder, entry)
    print(f"Review logged after step {len(steps)}. Climb at least {PLATEAU} more steps before the next one.")
    holdouts = [row for row in log if row["kind"] == "holdout"]
    if (card["target"] is not None or _has_holdout_target(card)) and not bar_fully_reached(card, card["best"]["score"], holdouts, log):
        target_desc = f"{number(card['best']['score'])} vs {number(card['target'])}" if card["target"] is not None else f"holdout vs {_holdout_target_label(card)}"
        print(
            f"Bar not reached ({target_desc}). "
            "Humans own abandoning --target / --holdout-target: do NOT merge, deploy, or close below the bar without posting an "
            "inline hillclimb_comment(options=[...]) decision card and waiting for human approval."
        )


def cmd_drop(args):
    folder = resolve(args.name)
    card = load(folder)
    if dirty(checkouts(card)):
        raise Fail("Commit or undo the current edit first.")
    if card["branch"] == card["base"]:
        raise Fail("This climb ran on its own base branch, so there is nothing to switch back to. Remove its card by hand.")
    stamp = time.strftime("%Y%m%d%H%M%S")
    kept = f"{card['branch']}-dropped-{stamp}"
    root = repo()
    restored = []
    for path, branch, base in [(root, card["branch"], card["base"])] + [
            (Path(extra["path"]), extra["branch"], extra["base"]) for extra in card.get("repos", [])]:
        if branch == base:
            continue
        old = f"{branch}-dropped-{stamp}"
        git("switch", "-q", base, cwd=path)
        git("branch", "-m", branch, old, cwd=path)
        mine = [os.path.relpath(root / lock, path) for lock in card["lock"]]
        mine = [lock for lock in mine if not lock.startswith("..") and git("ls-tree", "-r", "--name-only", old, "--", lock, cwd=path)]
        if mine:
            git("checkout", old, "--", *mine, cwd=path)
            git("reset", "-q", "--", *mine, cwd=path)
            restored += [os.path.relpath(path / lock, root) for lock in mine]
    _clean_runtime_state(folder, card["name"], root)
    print(f"Dropped {card['name']}. Back on {card['base']}. The old climb is on branch {kept}.")
    if restored:
        print("The check files are back in the tree, uncommitted, ready for a new init: " + ", ".join(restored))


def cmd_save(args):
    folder = resolve(args.name)
    print(save_kit(folder, load(folder)))


def cmd_kits(args):
    here = repo_key()
    found = []
    for path in kits_dir().glob("*/*.tar.gz"):
        with tarfile.open(path) as tar:
            meta = json.load(tar.extractfile("kit.json"))
        meta["check"] = " ; ".join([meta["check"]] if isinstance(meta["check"], str) else meta["check"])
        text = f"{meta['repo']} {meta['name']} {meta['goal']} {meta['check']}".lower()
        if all(word in text for word in args.words.lower().split()):
            found.append((meta["repo"] != here, -path.stat().st_mtime, str(path), meta))
    if not found:
        print("No saved kits match." if args.words else "No saved kits yet. init saves one.")
    for _, _, _, meta in sorted(found, key=lambda item: item[:3]):
        print(f"{meta['repo']}/{meta['name']:<24} {number(meta['baseline'])} -> {number(meta['best'])}  {meta['goal']}")
        print(f"    check: {meta['check']}  saved {meta['saved']}")


def cmd_reuse(args):
    path = find_kit(args.kit)
    meta, files = read_kit(path)
    root = repo()
    linked = [name for name in files if any((root / part).is_symlink() for part in [*Path(name).parents][:-1] + [Path(name)])]
    if linked:
        raise Fail("These kit paths go through a symlink. Remove it first: " + ", ".join(linked[:5]))
    clashes = [name for name, (data, _) in files.items() if (root / name).exists() and (root / name).read_bytes() != data]
    if clashes:
        raise Fail("These files exist and differ. Move them first: " + ", ".join(clashes[:5]))
    exclude_state()
    for name, (data, mode) in files.items():
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        target.chmod(mode)
    print(f"Restored {len(files)} files from {meta['repo']}/{meta['name']}, saved {meta['saved']}.")
    print(f"Goal then: {meta['goal']}. Result: {number(meta['baseline'])} -> {number(meta['best'])}.")
    print("Edit what differs for this goal, then start with:")
    print(init_command(meta))


def cmd_list(args):
    for path in sorted(climbs_dir().glob("*/card.json")):
        card = json.loads(path.read_text())
        print(f"{card['name']:<20} {card['branch']:<28} {number(card['baseline'])} -> {number(card['best']['score'])}  {card['goal']}")


# ---------------------------------------------------------------------------
# Parallel race lanes (isolated worktrees + concurrent check + serial promote)
# ---------------------------------------------------------------------------

def _validate_lane_name(name):
    if not name or not RACE_LANE_RE.fullmatch(name):
        raise Fail(f"Invalid lane name {name!r}. Use 1-48 letters, digits, '.', '_', or '-' starting with a letter or digit.")
    return name


def _lanes_meta_dir(folder):
    return folder / "lanes"


def _lanes_worktrees_root(card):
    return climbs_dir() / ".lanes" / card["name"]


def _lane_lock(lane_dir):
    lane_dir.mkdir(parents=True, exist_ok=True)
    handle = open(lane_dir / "lane.lock", "a")
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        raise Fail(f"Lane {lane_dir.name!r} is already running a check. Wait for it to finish.")
    return handle


def _read_lane_meta(lane_dir):
    path = lane_dir / "lane.json"
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return None


def _write_lane_meta(lane_dir, meta):
    lane_dir.mkdir(parents=True, exist_ok=True)
    tmp = lane_dir / f".lane.{os.getpid()}.tmp"
    tmp.write_text(json.dumps(meta, indent=2) + "\n")
    os.replace(tmp, lane_dir / "lane.json")


def _pid_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _effective_lane_status(meta):
    status = meta.get("status") or "created"
    if status == "running" and not _pid_alive(meta.get("pid")):
        return "interrupted"
    return status


def _list_lanes(folder):
    base = _lanes_meta_dir(folder)
    if not base.is_dir():
        return []
    out = []
    for entry in sorted(base.iterdir()):
        if not entry.is_dir():
            continue
        meta = _read_lane_meta(entry)
        if meta:
            out.append(meta)
    return out


def _normalize_rel_path(raw, flag_name):
    cleaned = (raw or "").strip().rstrip("/")
    if not cleaned or cleaned.startswith("/") or ".." in Path(cleaned).parts:
        raise Fail(f"{flag_name} must be a relative path inside the repository, got: {raw!r}")
    return cleaned


def _is_gitignored(rel_path, root):
    res = subprocess.run(["git", "check-ignore", "-q", rel_path], cwd=root, capture_output=True)
    return res.returncode == 0


def _clone_tree(src, dst):
    """Clone a directory or file using APFS CoW (macOS) or reflink (Linux) when available."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() or dst.is_symlink():
        if dst.is_dir() and not dst.is_symlink():
            shutil.rmtree(dst)
        else:
            dst.unlink()
    if sys.platform == "darwin":
        res = subprocess.run(["cp", "-cR", str(src), str(dst)], capture_output=True, text=True)
        if res.returncode == 0:
            return "apfs-cow"
    else:
        res = subprocess.run(["cp", "-a", "--reflink=auto", str(src), str(dst)], capture_output=True, text=True)
        if res.returncode == 0:
            return "reflink"
    if src.is_dir():
        shutil.copytree(src, dst, symlinks=True)
    else:
        shutil.copy2(src, dst)
    return "copy"


def _prune_excluded(target, globs):
    if not globs or not target.exists():
        return 0
    lowered = [g.lower() for g in globs]
    def _matches(name, rel):
        nl = name.lower()
        rl = rel.lower()
        rl_dir = rl + "/"
        parts = rl.split("/")
        return any(
            fnmatch.fnmatch(nl, g)
            or fnmatch.fnmatch(rl, g)
            or fnmatch.fnmatch(rl_dir, g)
            or any(fnmatch.fnmatch(seg, g) for seg in parts)
            for g in lowered
        )
    removed = 0
    if target.is_file() or target.is_symlink():
        if _matches(target.name, target.name):
            target.unlink(missing_ok=True)
            return 1
        return 0
    for dirpath, dirnames, filenames in os.walk(target):
        kept_dirs = []
        for dname in dirnames:
            dpath = Path(dirpath) / dname
            rel = dpath.relative_to(target).as_posix()
            if _matches(dname, rel):
                try:
                    if dpath.is_symlink() or dpath.is_file():
                        dpath.unlink(missing_ok=True)
                    else:
                        shutil.rmtree(dpath, ignore_errors=True)
                    removed += 1
                except OSError:
                    pass
            else:
                kept_dirs.append(dname)
        dirnames[:] = kept_dirs
        for fname in filenames:
            fpath = Path(dirpath) / fname
            rel = fpath.relative_to(target).as_posix()
            if _matches(fname, rel):
                try:
                    fpath.unlink(missing_ok=True)
                    removed += 1
                except OSError:
                    pass
    return removed


_LANE_SKIP_STATE_FILES = {
    "card.json", "log.jsonl", "notes.md", "last.txt", "best.txt",
    "pending-tree", "running.json", "running.log", "candidate-cache.json", "home",
}
_LANE_SKIP_STATE_DIRS = {".lanes", "lanes", "data", "__pycache__", "bridge"}


def _copy_state_subpath(src, dst):
    if src.is_file():
        if src.name in _LANE_SKIP_STATE_FILES:
            return
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        return
    if src.is_dir():
        for dirpath, dirnames, filenames in os.walk(src):
            dirnames[:] = [d for d in dirnames if d not in _LANE_SKIP_STATE_DIRS]
            rel_dir = Path(dirpath).relative_to(src)
            for fname in filenames:
                if fname in _LANE_SKIP_STATE_FILES:
                    continue
                sfile = Path(dirpath) / fname
                dfile = dst / rel_dir / fname
                dfile.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(sfile, dfile)


def _paths_overlap(a, b):
    return a == b or a.startswith(b + "/") or b.startswith(a + "/")


def _ensure_excluded(rel_path, repo_root):
    """Ensure a gitignored path (including symlinks that trailing-slash .gitignore rules miss) is excluded locally."""
    exclude = Path(git("rev-parse", "--git-path", "info/exclude", cwd=repo_root))
    if not exclude.is_absolute():
        exclude = Path(repo_root) / exclude
    exclude.parent.mkdir(parents=True, exist_ok=True)
    text = exclude.read_text() if exclude.exists() else ""
    rule = "/" + rel_path.strip().strip("/")
    if rule not in text.splitlines():
        exclude.write_text(text + ("" if text.endswith("\n") or not text else "\n") + rule + "\n")


def _hydrate_lane_worktree(main_root, card, worktree, clone_paths, link_paths, exclude_globs):
    """Copy locked .hill-climb scripts (never symlink so __file__.resolve() stays inside worktree),
    symlink read-only toolchains, and CoW-clone writable state directories."""
    main_hc = main_root / ".hill-climb"
    wt_hc = worktree / ".hill-climb"
    wt_hc.mkdir(parents=True, exist_ok=True)

    # 1. Copy engine and top-level scripts/configs inside .hill-climb/
    if main_hc.is_dir():
        for entry in sorted(main_hc.iterdir()):
            if entry.name in _LANE_SKIP_STATE_DIRS or entry.name in _LANE_SKIP_STATE_FILES:
                continue
            if entry.name == card["name"]:
                continue
            if entry.is_file():
                shutil.copy2(entry, wt_hc / entry.name)
            elif entry.is_dir() and entry.name in ("engine", "kits"):
                _copy_state_subpath(entry, wt_hc / entry.name)

    # 2. Copy any locked .hill-climb subpaths (including inside .hill-climb/<climb>/ if locked)
    for lock_rel in card.get("lock") or []:
        norm = lock_rel.rstrip("/")
        if norm.startswith(".hill-climb/") or norm == ".hill-climb":
            src = main_root / norm
            if src.exists():
                _copy_state_subpath(src, worktree / norm)

    # 3. Point climb.py invoked inside the worktree back to the main checkout
    (wt_hc / "home").write_text(str(main_root) + "\n")

    # 4. CoW-clone writable gitignored state directories (e.g. .data)
    norm_clones = [_normalize_rel_path(raw, "--clone") for raw in clone_paths]
    cloned_info = []
    for rel in norm_clones:
        src = main_root / rel
        if not src.exists():
            raise Fail(f"--clone path does not exist in main repo: {rel}")
        if not _is_gitignored(rel, main_root):
            raise Fail(f"--clone path {rel!r} is not gitignored. Only gitignored local state/caches should be cloned.")
        mode = _clone_tree(src, worktree / rel)
        pruned = _prune_excluded(worktree / rel, exclude_globs)
        cloned_info.append(f"{rel} ({mode}{f', pruned {pruned} excluded' if pruned else ''})")

    # 5. Symlink read-only gitignored toolchains/env files (skipping anything overlapping --clone)
    explicit_links = [_normalize_rel_path(p, "--link") for p in link_paths]
    candidate_links = list(dict.fromkeys(explicit_links + list(AUTO_LINK_PATHS)))
    linked_info = []
    for rel in candidate_links:
        if any(_paths_overlap(rel, c) for c in norm_clones):
            continue
        src = main_root / rel
        if not src.exists():
            if rel in explicit_links:
                raise Fail(f"--link path does not exist in main repo: {rel}")
            continue
        if not _is_gitignored(rel, main_root):
            if rel in explicit_links:
                raise Fail(f"--link path {rel!r} is not gitignored. Only gitignored environments/files should be linked.")
            continue
        dst = worktree / rel
        if not dst.exists() and not dst.is_symlink():
            dst.parent.mkdir(parents=True, exist_ok=True)
            os.symlink(src, dst)
            if not _is_gitignored(rel, worktree):
                _ensure_excluded(rel, main_root)
            linked_info.append(rel)

    # 6. Verify locked files match main fingerprint inside the worktree
    if card.get("lock"):
        if fingerprint(card["lock"], root=worktree) != card["fingerprint"]:
            raise Fail(
                f"Hydrated lane worktree {worktree} does not match locked file fingerprint. "
                "Ensure all locked files under .hill-climb/ are present and unmodified."
            )

    if dirty([worktree]):
        raise Fail(
            f"Lane worktree {worktree} is unexpectedly dirty after hydration. "
            "Check that cloned/linked paths are covered by .gitignore or .git/info/exclude."
        )
    return cloned_info, linked_info


def _export_worktree_patch(worktree, patch_path):
    """Export all tracked + untracked changes in worktree vs HEAD without mutating its git index."""
    patch_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_idx = tempfile.mkstemp(prefix=".hc-idx-", dir=str(patch_path.parent))
    os.close(fd)
    Path(tmp_idx).unlink(missing_ok=True)
    env = os.environ.copy()
    env["GIT_INDEX_FILE"] = tmp_idx
    try:
        for cmd in (["git", "read-tree", "HEAD"], ["git", "add", "-A"]):
            res = subprocess.run(cmd, cwd=worktree, env=env, capture_output=True, text=True)
            if res.returncode:
                raise Fail(f"{' '.join(cmd)} failed in lane worktree: {res.stderr.strip()}")
        diff_res = subprocess.run(
            [
                "git", "diff", "--cached", "--binary", "HEAD", "--", ".",
                ":(exclude)__pycache__", ":(exclude)**/__pycache__/**",
                ":(exclude)*.pyc", ":(exclude)*.pyo",
                ":(exclude).pytest_cache", ":(exclude)**/.pytest_cache/**",
            ],
            cwd=worktree, env=env, capture_output=True,
        )
        if diff_res.returncode:
            raise Fail(f"git diff failed in lane worktree: {_decode_pipe(diff_res.stderr).strip()}")
        patch_path.write_bytes(diff_res.stdout)
        return len(diff_res.stdout)
    finally:
        Path(tmp_idx).unlink(missing_ok=True)


def _remove_lane_worktree(main_root, worktree):
    wt = Path(worktree)
    if wt.exists():
        res = subprocess.run(["git", "worktree", "remove", "--force", str(wt)], cwd=main_root, capture_output=True, text=True)
        if res.returncode and wt.exists():
            shutil.rmtree(wt, ignore_errors=True)
    subprocess.run(["git", "worktree", "prune"], cwd=main_root, capture_output=True, text=True)


def cmd_race_start(args):
    folder = resolve(args.name)
    card = load(folder)
    if card.get("repos"):
        raise Fail("climb.py race currently supports single-repo climbs only.")
    main_root = repo()
    if git("branch", "--show-current", cwd=main_root) != card["branch"]:
        raise Fail(f"Switch {main_root} to {card['branch']} first.")
    if card["lock"] and fingerprint(card["lock"]) != card["fingerprint"]:
        raise Fail("Locked files changed in main checkout. Revert or run relock first.")

    lanes_req = [_validate_lane_name(name) for name in args.lanes]
    if len(set(lanes_req)) != len(lanes_req):
        raise Fail("Duplicate lane names in race start.")

    existing = _list_lanes(folder)
    active_existing = [m for m in existing if _effective_lane_status(m) not in ("promoted", "discarded")]
    total_active = len(active_existing) + len([n for n in lanes_req if not any(m["lane"] == n for m in active_existing)])
    if total_active > MAX_RACE_LANES and not args.force:
        raise Fail(
            f"Refusing to run {total_active} active lanes at once (cap {MAX_RACE_LANES}). "
            "Cap parallel races to 2-4 genuinely orthogonal hypotheses to avoid overfitting to evaluation noise "
            "(clean old lanes with `climb.py race clean --all` or pass --force intentionally)."
        )

    base_ref = args.from_ref or "HEAD"
    base_commit = git("rev-parse", base_ref, cwd=main_root)
    clone_paths = list(dict.fromkeys((card.get("race_clone") or []) + (args.clone or [])))
    link_paths = list(dict.fromkeys((card.get("race_link") or []) + (args.link or [])))
    exclude_globs = list(dict.fromkeys((card.get("race_exclude") or []) + (args.exclude or [])))

    seed_patch = None
    if args.seed_patch:
        sp = Path(args.seed_patch).expanduser().resolve()
        if not sp.is_file():
            raise Fail(f"--seed-patch file not found: {args.seed_patch}")
        seed_patch = sp

    idea_map = {}
    for item in args.idea or []:
        if ":" in item:
            k, v = item.split(":", 1)
            idea_map[k.strip()] = v.strip()

    wt_root = _lanes_worktrees_root(card)
    wt_root.mkdir(parents=True, exist_ok=True)
    created = []
    for lane in lanes_req:
        lane_dir = _lanes_meta_dir(folder) / lane
        worktree = wt_root / lane
        if worktree.exists():
            if not args.replace:
                raise Fail(f"Lane {lane!r} already exists at {worktree}. Pass --replace or run `climb.py race clean {lane}`.")
            _remove_lane_worktree(main_root, worktree)
        git("worktree", "add", "--detach", str(worktree), base_commit, cwd=main_root)
        try:
            cloned_info, linked_info = _hydrate_lane_worktree(main_root, card, worktree, clone_paths, link_paths, exclude_globs)
            if seed_patch is not None:
                res = subprocess.run(["git", "apply", "--3way", "--whitespace=nowarn", str(seed_patch)], cwd=worktree, capture_output=True, text=True)
                if res.returncode:
                    res2 = subprocess.run(["git", "apply", "--whitespace=nowarn", str(seed_patch)], cwd=worktree, capture_output=True, text=True)
                    if res2.returncode:
                        raise Fail(f"Failed to apply --seed-patch in lane {lane!r}: {(res.stderr or res2.stderr).strip()}")
                git("reset", "-q", cwd=worktree)
        except BaseException:
            _remove_lane_worktree(main_root, worktree)
            raise
        meta = {
            "lane": lane,
            "climb": card["name"],
            "idea": idea_map.get(lane) or None,
            "base_commit": base_commit,
            "base_score": card["best"]["score"],
            "worktree": str(worktree),
            "status": "created",
            "score": None,
            "delta": None,
            "beats_best": None,
            "held": None,
            "guards_ok": None,
            "seconds": None,
            "diff_lines": None,
            "files": [],
            "why": None,
            "delta_summary": None,
            "seed_patch": str(seed_patch) if seed_patch else None,
            "clone_paths": clone_paths,
            "link_paths": link_paths,
            "exclude_globs": exclude_globs,
            "created_at": time.time(),
            "started_at": None,
            "finished_at": None,
            "pid": None,
        }
        _write_lane_meta(lane_dir, meta)
        created.append((lane, worktree, cloned_info, linked_info))

    print(f"Started {len(created)} parallel race lane(s) for {card['name']} from {base_commit[:8]} (current best {number(card['best']['score'])}):")
    for lane, worktree, cloned_info, linked_info in created:
        notes = []
        if cloned_info:
            notes.append("cloned: " + ", ".join(cloned_info))
        if linked_info:
            notes.append("linked: " + ", ".join(linked_info))
        if seed_patch:
            notes.append(f"seeded: {seed_patch.name}")
        extra = f"  [{'; '.join(notes)}]" if notes else ""
        print(f"  {lane:<20} {worktree}{extra}")
    print("Each worker edits ONLY inside its lane worktree, then runs in parallel:")
    print(f"  python3 {os.path.abspath(__file__)} race check <lane> \"<idea>\" --name {card['name']}")


def cmd_race_check(args):
    folder = resolve(args.name)
    card = load(folder)
    lane = _validate_lane_name(args.lane)
    lane_dir = _lanes_meta_dir(folder) / lane
    meta = _read_lane_meta(lane_dir)
    if meta is None:
        raise Fail(f"No race lane named {lane!r} for climb {card['name']}. Run: climb.py race start {lane}")
    worktree = Path(meta["worktree"])
    if not worktree.is_dir():
        raise Fail(f"Lane worktree missing at {worktree}. Recreate with: climb.py race start {lane} --replace")

    lane_lock = _lane_lock(lane_dir)
    cache_path = lane_dir / "candidate-cache.json"
    try:
        if card["lock"] and fingerprint(card["lock"], root=worktree) != card["fingerprint"]:
            raise Fail(f"Locked files changed inside lane {lane!r}. Undo locked-file edits before checking.")
        if not dirty([worktree]):
            raise Fail(f"No change to test in lane {lane!r} ({worktree}). Edit code inside that worktree first.")
        files_changed, diff_lines = diff_stats([worktree], base_root=worktree)
        big = too_big(changed_files([worktree], base_root=worktree), base_root=worktree)
        if big:
            raise Fail(f"Lane {lane!r} contains a file over {COMMIT_LIMIT // 1_000_000} MB: {big[0]}")

        best = card["best"]["score"]
        log_before = rows(folder)
        timed_prior = [r["seconds"] for r in log_before if isinstance(r.get("seconds"), (int, float))]
        avg_check_sec = (sum(timed_prior) / len(timed_prior)) if timed_prior else 0.0
        run_guards_first = bool(card["guards"]) and not getattr(args, "no_guards_first", False) and (
            getattr(args, "guards_first", False) or avg_check_sec >= 60.0
        )
        probe_cmd = getattr(args, "probe", None) or (None if getattr(args, "no_probe", False) else card.get("probe"))
        lane_env = {
            "HILLCLIMB_CACHE_FILE": str(cache_path),
            "HILLCLIMB_CACHE_TOKEN": uuid.uuid4().hex,
            "HILLCLIMB_LANE": lane,
            "PYTHONDONTWRITEBYTECODE": "1",
            **hc_cassette.cassette_env(folder, enabled=os.environ.get("HILLCLIMB_NO_CACHE") != "1"),
        }
        started_at = time.time()
        lane_log = lane_dir / "running.log"
        _reset_run_log(lane_log, f"▸ lane {lane} started: {(args.idea or '')[:140]}")
        meta.update({
            "idea": args.idea,
            "status": "running",
            "phase": "guards" if run_guards_first else ("probe" if probe_cmd else "check"),
            "started_at": started_at,
            "finished_at": None,
            "pid": os.getpid(),
            "files": files_changed,
            "diff_lines": diff_lines,
            "dev_score": None,
            "val_score": None,
            "why": None,
        })
        _write_lane_meta(lane_dir, meta)

        guards_passed_pre = False
        if run_guards_first:
            _append_run_log(lane_log, "● running pre-check guards...")
            failed = failing_guards(card["guards"], card["timeout"], env=lane_env, cwd=worktree, log_path=lane_log)
            if failed:
                _append_run_log(lane_log, f"✗ pre-check guard failed: {failed[0]}")
                meta.update({
                    "status": "failed",
                    "phase": "done",
                    "guards_ok": False,
                    "why": f"guard failed (pre-check): {failed[0]}",
                    "seconds": round(time.time() - started_at, 2),
                    "finished_at": time.time(),
                    "pid": None,
                })
                _write_lane_meta(lane_dir, meta)
                print(f"lane {lane} failed  (pre-check guard failed: {failed[0]})\n{failed[1]}")
                return
            _append_run_log(lane_log, "✓ pre-check guards passed")
            guards_passed_pre = True

        if probe_cmd:
            meta["phase"] = "probe"
            _write_lane_meta(lane_dir, meta)
            _append_run_log(lane_log, f"● running fast slice probe: {probe_cmd[:120]}")
            probe_res, probe_out, probe_err = _run(probe_cmd, card["timeout"], env=lane_env, cwd=worktree, log_path=lane_log, log_prefix="probe  ")
            probe_target_err = _probe_target_failed(card, probe_res) if (probe_res is not None and probe_res.returncode == 0) else None
            if probe_res is None or probe_res.returncode or probe_target_err:
                _append_run_log(lane_log, f"✗ pre-check probe failed{f': {probe_target_err}' if probe_target_err else ''}")
                detail = (
                    f"timed out after {card['timeout']}s\n{tail(probe_out + probe_err)}"
                    if probe_res is None
                    else (probe_target_err if probe_target_err else failure_excerpt(probe_res))
                )
                meta.update({
                    "status": "failed",
                    "phase": "done",
                    "guards_ok": guards_passed_pre if run_guards_first else None,
                    "why": f"probe failed (pre-check): {probe_target_err or probe_cmd}",
                    "seconds": round(time.time() - started_at, 2),
                    "finished_at": time.time(),
                    "pid": None,
                })
                _write_lane_meta(lane_dir, meta)
                print(f"lane {lane} failed  (pre-check probe failed: {probe_target_err or probe_cmd})\n{detail}")
                return
            _append_run_log(lane_log, "✓ fast slice probe passed")

        last_out = lane_dir / "last.txt"
        val_score = None
        val_skipped = None
        lane_measure_meta = {}
        objectives = card.get("objectives")
        pareto_eval = None
        val_seconds = 0.0
        lane_val_raw = {}
        lane_eval_cache = hc_turbo.EvalCache(
            folder,
            enabled=not (
                getattr(args, "no_cache", False)
                or os.environ.get("HILLCLIMB_NO_CACHE") == "1"
                or card.get("paired")
                or card["runs"] > 1
            ),
        )
        lane_tree_fp = (
            hc_turbo.compute_working_tree_fingerprint([worktree], root_labels=[str(repo())])
            if lane_eval_cache.enabled
            else None
        )
        lane_lock_fp = str(card.get("fingerprint") or "")
        run_lane_parallel = bool(card.get("val")) and not card.get("paired") and _splits_parallel(card)
        lane_split_t0 = time.monotonic()
        try:
            if run_lane_parallel:
                meta["phase"] = "check+val"
                _write_lane_meta(lane_dir, meta)
                _append_run_log(lane_log, "● dev check + blind val split running in parallel...")
                es_incumbent = card["best"].get("dev_score", best)
                es_cfg = (
                    (es_incumbent, card["direction"], threshold(card["min_gain"], es_incumbent))
                    if card.get("race_early_stop") and card["runs"] >= 3 and not objectives
                    else None
                )
                with ThreadPoolExecutor(max_workers=2) as split_pool:
                    dev_fut = split_pool.submit(
                        measure,
                        card["check"], card["runs"], card["timeout"], last_out,
                        card["score"], score_mode(card), env=lane_env, cwd=worktree,
                        log_path=lane_log, log_prefix="dev    ",
                        early_stop=es_cfg, meta_out=lane_measure_meta, objectives=objectives,
                        score_format=card.get("score_format"), direction=card["direction"],
                        eval_cache=lane_eval_cache, tree_fp=lane_tree_fp, lock_fp=lane_lock_fp,
                    )
                    val_fut = split_pool.submit(
                        measure_val, card, cwd=worktree, raw_out=lane_val_raw,
                        eval_cache=lane_eval_cache, tree_fp=lane_tree_fp, lock_fp=lane_lock_fp,
                    )
                    dev_score, _, dev_seconds = dev_fut.result()
                    val_score, val_seconds = val_fut.result()
            elif card.get("paired"):
                meta["phase"] = "check"
                _write_lane_meta(lane_dir, meta)
                _append_run_log(lane_log, "● dev check running...")
                dev_score, _, dev_seconds = paired(
                    lane_dir, card, cache_env=lane_env, roots=[worktree],
                    last_out=last_out, log_path=lane_log, meta_out=lane_measure_meta,
                )
            else:
                meta["phase"] = "check"
                _write_lane_meta(lane_dir, meta)
                _append_run_log(lane_log, "● dev check running...")
                es_incumbent = card["best"].get("dev_score", best)
                es_cfg = (
                    (es_incumbent, card["direction"], threshold(card["min_gain"], es_incumbent))
                    if card.get("race_early_stop") and card["runs"] >= 3 and not objectives
                    else None
                )
                dev_score, _, dev_seconds = measure(
                    card["check"], card["runs"], card["timeout"], last_out,
                    card["score"], score_mode(card), env=lane_env, cwd=worktree,
                    log_path=lane_log, log_prefix="dev    ",
                    early_stop=es_cfg, meta_out=lane_measure_meta, objectives=objectives,
                    score_format=card.get("score_format"), direction=card["direction"],
                    eval_cache=lane_eval_cache, tree_fp=lane_tree_fp, lock_fp=lane_lock_fp,
                )
            if objectives:
                cand_vals = lane_measure_meta.get("objective_values") or {}
                pstate = hc_pareto.load_pareto(folder)
                if pstate is None:
                    raise Fail("pareto.json is missing for a multi-objective climb.")
                pareto_eval = hc_pareto.evaluate_candidate(pstate, cand_vals, 0, args.idea)
                cand_single_hv = float(hc_pareto.compute_hypervolume([cand_vals], pstate["reference"], pstate.get("scales") or {}, objectives))
                if select_mode(card) != "dev":
                    if not card["paired"]:
                        dev_score = cand_single_hv
                elif pareto_eval["accepted"]:
                    dev_score = float(pareto_eval["new_hv"])
                elif not card["paired"]:
                    dev_score = cand_single_hv
                meta["values"] = cand_vals
                meta["hypervolume"] = dev_score
            if lane_measure_meta.get("early_stopped"):
                meta["early_stopped"] = True
                meta["runs_saved"] = lane_measure_meta.get("runs_saved", 0)
            try:
                (lane_dir / "cases.jsonl").unlink(missing_ok=True)
                hc_telemetry.record_run_outputs(
                    lane_dir, lane_measure_meta.get("run_outputs") or [],
                    step=0, commit=meta.get("base_commit"), lane=lane,
                    direction=card["direction"],
                )
            except Exception:
                pass
            _append_run_log(lane_log, f"✓ dev check finished: {number(dev_score)} ({dev_seconds:.1f}s)")
            if run_lane_parallel:
                _append_run_log(lane_log, f"✓ blind val split finished ({val_seconds:.1f}s)")
            elif card.get("val"):
                if (
                    not objectives
                    and not card.get("prefer_simpler")
                    and _dev_cannot_beat_best(card, dev_score, best)
                ):
                    val_skipped = "dev_below_best"
                    meta["val_skipped"] = val_skipped
                    meta["dev_score"] = dev_score
                    _append_run_log(
                        lane_log,
                        f"↷ skipped blind val split (select_on=min and dev {number(dev_score)} cannot beat best {number(best)})",
                    )
                else:
                    meta["dev_score"] = dev_score
                    meta["phase"] = "val"
                    _write_lane_meta(lane_dir, meta)
                    _append_run_log(lane_log, "● blind val split running (aggregate-only — per-case output suppressed)")
                    val_score, val_seconds = measure_val(
                        card, cwd=worktree, raw_out=lane_val_raw,
                        eval_cache=lane_eval_cache, tree_fp=lane_tree_fp, lock_fp=lane_lock_fp,
                    )
                    _append_run_log(lane_log, f"✓ blind val split finished ({val_seconds:.1f}s)")
            score = dev_score if val_skipped else select_score(card, dev_score, val_score)
            seconds = (time.monotonic() - lane_split_t0) if run_lane_parallel else (dev_seconds + val_seconds)
        except Fail as error:
            lines = [ln.strip() for ln in str(error).splitlines() if ln.strip()]
            why = lines[0][:180] if lines else "check failed"
            _append_run_log(lane_log, f"✗ check broke: {why}")
            meta.update({
                "status": "broke",
                "phase": "done",
                "why": why,
                "seconds": round(time.time() - started_at, 2),
                "finished_at": time.time(),
                "pid": None,
            })
            _write_lane_meta(lane_dir, meta)
            print(f"lane {lane} broke   {args.idea}\n{error}\nOutput: {last_out}")
            return

        if not guards_passed_pre and card["guards"]:
            meta["phase"] = "guards"
            _write_lane_meta(lane_dir, meta)
            _append_run_log(lane_log, "● running post-check guards...")
            failed = failing_guards(card["guards"], card["timeout"], env=lane_env, cwd=worktree, log_path=lane_log)
            if failed:
                _append_run_log(lane_log, f"✗ guard failed: {failed[0]}")
                meta.update({
                    "status": "failed",
                    "phase": "done",
                    "score": score,
                    "dev_score": dev_score if val_score is not None else None,
                    "val_score": val_score,
                    "delta": round(score - best, 6),
                    "beats_best": False,
                    "guards_ok": False,
                    "why": f"guard failed: {failed[0]}",
                    "seconds": round(seconds, 2),
                    "finished_at": time.time(),
                    "pid": None,
                })
                _write_lane_meta(lane_dir, meta)
                print(f"lane {lane} failed  {number(score)} but guard failed: {failed[0]}\n{failed[1]}")
                return
            _append_run_log(lane_log, "✓ post-check guards passed")

        if card["lock"] and fingerprint(card["lock"], root=worktree) != card["fingerprint"]:
            meta.update({
                "status": "broke",
                "phase": "done",
                "why": "the check or a guard changed a locked file",
                "seconds": round(seconds, 2),
                "finished_at": time.time(),
                "pid": None,
            })
            _write_lane_meta(lane_dir, meta)
            print(f"lane {lane} broke   the check or a guard changed a locked file.")
            return

        _export_worktree_patch(worktree, lane_dir / "patch.diff")
        delta_block, delta_summary = diff_check_outputs(folder / "best.txt", last_out, card["direction"])
        eps_tie = 1e-12 * max(1.0, abs(best))
        lane_simpler = False
        if objectives and select_mode(card) == "dev":
            is_winner = bool(pareto_eval and pareto_eval["accepted"])
            held = bool(
                meta.get("values")
                and card["best"].get("values")
                and hc_pareto.vectors_equal(meta["values"], card["best"]["values"], objectives)
            )
            if not is_winner and held and card.get("prefer_simpler"):
                bc, ac = hc_archive.measure_diff_complexity(worktree, locked=card.get("lock") or [])
                if hc_archive.is_strictly_simpler(bc, ac):
                    lane_simpler = True
                    is_winner = True
            why_no_win = None if is_winner else (pareto_eval.get("reason") if pareto_eval else "dominated")
        else:
            is_winner = better(card, score, best)
            held = (score >= best - eps_tie) if card["direction"] == "max" else (score <= best + eps_tie)
            if held and card.get("prefer_simpler"):
                bc, ac = hc_archive.measure_diff_complexity(worktree, locked=card.get("lock") or [])
                if hc_archive.is_strictly_simpler(bc, ac):
                    lane_simpler = True
            why_no_win = None if is_winner else ("held best" if held else "no gain")
            if is_winner and card.get("stat_test"):
                st_res = _run_split_stat_test(folder, card, dev_score, val_score, best, last_out, lane_val_raw.get("text", ""))
                if st_res is not None:
                    meta["stat_test"] = st_res
                    if st_res.get("sufficient") and not st_res.get("significant"):
                        is_winner = False
                        why_no_win = f"stat test ({st_res['method']}) not significant (p={st_res['p_value']:.4f}, n={st_res['n']})"
            if not is_winner and lane_simpler:
                is_winner = True
                why_no_win = None
        meta.update({
            "status": "winner" if is_winner else "checked",
            "phase": "done",
            "score": score,
            "dev_score": dev_score if val_score is not None else None,
            "val_score": val_score,
            "delta": round(score - best, 6),
            "beats_best": is_winner,
            "held": held,
            "guards_ok": True,
            "seconds": round(seconds, 2),
            "files": files_changed,
            "diff_lines": diff_lines,
            "delta_summary": delta_summary,
            "why": why_no_win,
            "finished_at": time.time(),
            "pid": None,
        })
        _write_lane_meta(lane_dir, meta)
        tag = "WINNER" if is_winner else ("HELD" if held else "NO GAIN")
        split_info = _split_tag(card, dev_score, val_score)
        print(
            f"lane {lane} {tag:<7} {number(score)} ({_signed_delta(score - best)} vs best {number(best)}, "
            f"{seconds:.1f}s, {diff_lines} lines){split_info}  {args.idea}"
        )
        print(f"Output: {last_out}  |  Patch: {lane_dir / 'patch.diff'}")
        if delta_block:
            print(delta_block)
        if is_winner:
            print(f"Promote with: python3 {os.path.abspath(__file__)} race promote {lane} --name {card['name']}")
    finally:
        cache_path.unlink(missing_ok=True)
        lane_lock.close()


def cmd_race_status(args):
    folder = resolve(args.name)
    card = load(folder)
    best = card["best"]["score"]
    direction = card["direction"]
    lanes = _list_lanes(folder)
    objectives = card.get("objectives")
    pstate_now = hc_pareto.load_pareto(folder) if objectives else None
    enriched = []
    for meta in lanes:
        eff = _effective_lane_status(meta)
        elapsed = None
        if eff == "running" and isinstance(meta.get("started_at"), (int, float)):
            elapsed = round(max(0.0, time.time() - meta["started_at"]), 1)
        score = meta.get("score")
        delta = (score - best) if isinstance(score, (int, float)) else None
        if objectives and select_mode(card) == "dev" and pstate_now is not None and isinstance(meta.get("values"), dict) and meta.get("guards_ok") is not False:
            beats = bool(hc_pareto.evaluate_candidate(pstate_now, meta["values"], 0, "")["accepted"])
        else:
            beats = better(card, score, best) if isinstance(score, (int, float)) and meta.get("guards_ok") is not False else False
        enriched.append({**meta, "effective_status": eff, "elapsed": elapsed, "delta_vs_current_best": delta, "beats_current_best": beats})

    def sort_key(m):
        status_rank = {"winner": 0, "checked": 1, "running": 2, "created": 3, "promoted": 4, "failed": 5, "broke": 6, "interrupted": 7}
        sc = m.get("score")
        if isinstance(sc, (int, float)):
            score_order = -sc if direction == "max" else sc
        else:
            score_order = float("inf")
        return (0 if m["beats_current_best"] else 1, status_rank.get(m["effective_status"], 9), score_order, m["lane"])

    enriched.sort(key=sort_key)

    comp = hc_diagnose.analyze_race_complementarity(folder, card, lanes)
    if getattr(args, "json", False):
        print(json.dumps({
            "climb": card["name"],
            "best": best,
            "direction": direction,
            "select_on": select_mode(card),
            "target": card.get("target"),
            "holdout_target": card.get("holdout_target"),
            "lanes": enriched,
            "complementarity": comp,
        }, indent=2))
        return

    if not enriched:
        print(f"No race lanes for {card['name']} (current best {number(best)}). Start one with: climb.py race start lane-a lane-b")
        return

    sel_lbl = f", select_on={select_mode(card)}" if card.get("val") else ""
    print(f"Race leaderboard for {card['name']} (current best {number(best)}, {direction}{sel_lbl}):")
    for m in enriched:
        st = m["effective_status"].upper()
        if m["effective_status"] == "running" and m["elapsed"] is not None:
            st = f"RUN({m['elapsed']:.0f}s)"
        elif m["beats_current_best"] and m["effective_status"] not in ("promoted",):
            st = "WINNER"
        sc_str = number(m["score"]) if isinstance(m.get("score"), (int, float)) else "-"
        dl_str = _signed_delta(m["delta_vs_current_best"]) if isinstance(m.get("delta_vs_current_best"), (int, float)) else "-"
        lines_str = f"{m['diff_lines']}L" if isinstance(m.get("diff_lines"), int) else "-"
        sec_str = f"{m['seconds']:.0f}s" if isinstance(m.get("seconds"), (int, float)) else "-"
        split_s = ""
        if isinstance(m.get("dev_score"), (int, float)) and isinstance(m.get("val_score"), (int, float)):
            split_s = f" [dev={number(m['dev_score'])}, val={number(m['val_score'])}]"
        idea = (m.get("idea") or "(no idea yet)")[:72]
        print(f"  {m['lane']:<20} {st:<11} {sc_str:>8} ({dl_str:>8})  {lines_str:>5} {sec_str:>5}{split_s}  {idea}")
        if m.get("why") and m["effective_status"] in ("failed", "broke", "interrupted"):
            print(f"      why: {m['why']}")
        elif m.get("delta_summary"):
            print(f"      diff: {m['delta_summary']}")
        lcomp = comp["lanes"].get(m["lane"])
        if lcomp and (lcomp["fixed"] or lcomp["regressed"]):
            parts = []
            if lcomp["fixed"]:
                parts.append(f"+{len(lcomp['fixed'])} fixed ({', '.join(lcomp['fixed'][:3])})")
            if lcomp["regressed"]:
                parts.append(f"-{len(lcomp['regressed'])} regressed ({', '.join(lcomp['regressed'][:3])})")
            print("      cases: " + " | ".join(parts))
    if comp["graft_pairs"]:
        print("\nComplementary graft opportunities:")
        for gp in comp["graft_pairs"][:3]:
            print(
                f"  {gp['lane_a']} (+{len(gp['unique_a'])} unique) + {gp['lane_b']} (+{len(gp['unique_b'])} unique) "
                f"-> {gp['combined_fixes']} combined fixes: `{gp['command']}`"
            )
    winners = [m for m in enriched if m["beats_current_best"] and m["effective_status"] not in ("promoted", "running")]
    if winners:
        top = winners[0]
        print(f"\nTop winner: {top['lane']} ({number(top['score'])}, {_signed_delta(top['delta_vs_current_best'])})")
        print(f"Next: python3 {os.path.abspath(__file__)} race promote {top['lane']} --name {card['name']}")


def cmd_race_promote(args):
    folder = resolve(args.name)
    card = load(folder)
    if card.get("repos"):
        raise Fail("climb.py race currently supports single-repo climbs only.")
    main_root = repo()
    if git("branch", "--show-current", cwd=main_root) != card["branch"]:
        raise Fail(f"Switch {main_root} to {card['branch']} first.")
    if dirty([main_root]):
        raise Fail("Main checkout has uncommitted edits. Commit or undo them before promoting a race lane.")
    if card["lock"] and fingerprint(card["lock"]) != card["fingerprint"]:
        raise Fail("Locked files changed in main checkout.")

    lane = _validate_lane_name(args.lane)
    lane_dir = _lanes_meta_dir(folder) / lane
    meta = _read_lane_meta(lane_dir)
    if meta is None:
        raise Fail(f"No race lane named {lane!r} for climb {card['name']}.")
    if _effective_lane_status(meta) == "running":
        raise Fail(f"Lane {lane!r} is still running a check. Wait for it to finish before promoting.")

    worktree = Path(meta["worktree"])
    patch_path = lane_dir / "patch.diff"
    if worktree.is_dir() and dirty([worktree]):
        if card["lock"] and fingerprint(card["lock"], root=worktree) != card["fingerprint"]:
            raise Fail(f"Locked files changed inside lane {lane!r}; refusing to promote.")
        _export_worktree_patch(worktree, patch_path)
    if not patch_path.is_file() or patch_path.stat().st_size == 0:
        raise Fail(f"Lane {lane!r} has an empty patch — nothing to promote.")

    applied = subprocess.run(
        ["git", "apply", "--3way", "--whitespace=nowarn", str(patch_path)],
        cwd=main_root, capture_output=True, text=True,
    )
    if applied.returncode:
        git("reset", "--hard", "-q", "HEAD", cwd=main_root)
        git("clean", "-fdq", cwd=main_root)
        applied2 = subprocess.run(
            ["git", "apply", "--whitespace=nowarn", str(patch_path)],
            cwd=main_root, capture_output=True, text=True,
        )
        if applied2.returncode:
            git("reset", "--hard", "-q", "HEAD", cwd=main_root)
            git("clean", "-fdq", cwd=main_root)
            raise Fail(
                f"Patch from lane {lane!r} did not apply cleanly onto current HEAD ({card['best']['commit'][:8]}): "
                f"{(applied.stderr or applied2.stderr).strip()}\n"
                "If another lane was promoted first, start a fresh lane from HEAD and rebase your second idea."
            )
    git("reset", "-q", cwd=main_root)

    prev_commit = card["best"]["commit"]
    idea = args.idea or meta.get("idea") or f"promote lane {lane}"
    skip_redundant_probe = (
        bool(getattr(args, "no_probe", False))
        or (not getattr(args, "probe", None) and meta.get("base_commit") == prev_commit and meta.get("status") in ("checked", "winner"))
    )
    try_args = argparse.Namespace(
        name=card["name"],
        idea=idea,
        fix=bool(getattr(args, "fix", False)),
        accept_drop=bool(getattr(args, "accept_drop", False)),
        guards_first=bool(getattr(args, "guards_first", False)),
        no_guards_first=bool(getattr(args, "no_guards_first", False)),
        probe=getattr(args, "probe", None),
        no_probe=skip_redundant_probe,
    )
    print(f"Promoting race lane {lane!r} onto {card['branch']} via canonical `climb.py try`...")
    try:
        cmd_try(try_args)
    except BaseException:
        if git("rev-parse", "HEAD", cwd=main_root) == prev_commit:
            git("reset", "--hard", "-q", "HEAD", cwd=main_root)
            git("clean", "-fdq", cwd=main_root)
        raise
    updated = load(folder)
    if updated["best"]["commit"] != prev_commit:
        meta["status"] = "promoted"
        meta["promoted_commit"] = updated["best"]["commit"]
        meta["promoted_step"] = updated["best"]["step"]
        meta["promoted_at"] = time.time()
        _write_lane_meta(lane_dir, meta)
        if not getattr(args, "keep_lane", False):
            _remove_lane_worktree(main_root, worktree)
            print(f"Promoted lane {lane!r} as step {updated['best']['step']} ({updated['best']['commit'][:8]}) and removed its worktree.")
        else:
            print(f"Promoted lane {lane!r} as step {updated['best']['step']} ({updated['best']['commit'][:8]}) (worktree kept).")
    else:
        print(f"Promotion of lane {lane!r} did not beat main HEAD; main checkout was restored cleanly and lane {lane!r} was preserved.")


def cmd_race_clean(args):
    folder = resolve(args.name)
    card = load(folder)
    main_root = repo()
    lanes = _list_lanes(folder)
    targets = [_validate_lane_name(n) for n in (args.lanes or [])]
    if not targets and not args.all:
        targets = [m["lane"] for m in lanes if _effective_lane_status(m) != "running"]
    elif args.all:
        targets = [m["lane"] for m in lanes]
        lanes_meta = _lanes_meta_dir(folder)
        if lanes_meta.is_dir():
            for child in sorted(lanes_meta.iterdir()):
                if child.is_dir() and child.name not in targets:
                    targets.append(child.name)
    removed = []
    for lane in targets:
        lane_dir = _lanes_meta_dir(folder) / lane
        meta = _read_lane_meta(lane_dir)
        wt = Path(meta["worktree"]) if meta and meta.get("worktree") else (_lanes_worktrees_root(card) / lane)
        if meta and _effective_lane_status(meta) == "running" and not args.force:
            raise Fail(f"Lane {lane!r} is still running (pid {meta.get('pid')}). Wait or pass --force.")
        _remove_lane_worktree(main_root, wt)
        if not getattr(args, "worktrees_only", False) and lane_dir.exists():
            shutil.rmtree(lane_dir, ignore_errors=True)
        removed.append(lane)
    wt_root = _lanes_worktrees_root(card)
    if wt_root.is_dir() and not any(wt_root.iterdir()):
        wt_root.rmdir()
    print(f"Cleaned {len(removed)} race lane(s)" + (f": {', '.join(removed)}" if removed else "."))


def cmd_race_graft(args):
    folder = resolve(args.name)
    card = load(folder)
    if card.get("repos"):
        raise Fail("climb.py race graft currently supports single-repo climbs only.")
    main_root = repo()
    lane_a = _validate_lane_name(args.lane_a)
    lane_b = _validate_lane_name(args.lane_b)
    if lane_a == lane_b:
        raise Fail("Pass two distinct lane names to race graft.")
    dir_a = _lanes_meta_dir(folder) / lane_a
    dir_b = _lanes_meta_dir(folder) / lane_b
    meta_a = _read_lane_meta(dir_a)
    meta_b = _read_lane_meta(dir_b)
    if meta_a is None:
        raise Fail(f"No race lane named {lane_a!r} for climb {card['name']}.")
    if meta_b is None:
        raise Fail(f"No race lane named {lane_b!r} for climb {card['name']}.")

    for lane_name, ldir, lmeta in ((lane_a, dir_a, meta_a), (lane_b, dir_b, meta_b)):
        if _effective_lane_status(lmeta) == "running":
            raise Fail(f"Lane {lane_name!r} is still running a check. Wait for it to finish before grafting.")
        wt = Path(lmeta["worktree"])
        pp = ldir / "patch.diff"
        if wt.is_dir() and dirty([wt]):
            if card["lock"] and fingerprint(card["lock"], root=wt) != card["fingerprint"]:
                raise Fail(f"Locked files changed inside lane {lane_name!r}; refusing to graft.")
            _export_worktree_patch(wt, pp)
        if not pp.is_file() or pp.stat().st_size == 0:
            raise Fail(f"Lane {lane_name!r} has an empty patch — nothing to graft.")

    base_txt = (folder / "best.txt").read_text(encoding="utf-8", errors="replace") if (folder / "best.txt").is_file() else ""
    txt_a = (dir_a / "last.txt").read_text(encoding="utf-8", errors="replace") if (dir_a / "last.txt").is_file() else ""
    txt_b = (dir_b / "last.txt").read_text(encoding="utf-8", errors="replace") if (dir_b / "last.txt").is_file() else ""
    comp = hc_archive.analyze_complementarity(base_txt, txt_a, txt_b, card["direction"])

    head_now = git("rev-parse", "HEAD", cwd=main_root)
    base_a = meta_a.get("base_commit")
    base_b = meta_b.get("base_commit")
    base_commit = head_now if (base_a != base_b or not base_a) else base_a
    wt_root = _lanes_worktrees_root(card)
    wt_root.mkdir(parents=True, exist_ok=True)
    raw_graft_lane = f"graft-{lane_a[:16]}-{lane_b[:16]}"
    graft_lane = re.sub(r"[^A-Za-z0-9._-]+", "-", raw_graft_lane).strip("-")[:48]
    if not RACE_LANE_RE.fullmatch(graft_lane):
        graft_lane = f"graft-{uuid.uuid4().hex[:8]}"
    graft_dir = _lanes_meta_dir(folder) / graft_lane
    graft_existed = (graft_dir / "lane.json").is_file()
    if not graft_existed:
        active_lanes = [
            m for m in _list_lanes(folder)
            if _effective_lane_status(m) not in ("promoted", "discarded")
        ]
        if len(active_lanes) >= MAX_RACE_LANES:
            raise Fail(
                f"Race lane cap reached ({len(active_lanes)}/{MAX_RACE_LANES} active lanes). "
                "Clean an unneeded lane with `climb.py race clean <lane>` before grafting a new lane."
            )
    graft_dir.mkdir(parents=True, exist_ok=True)
    graft_wt = wt_root / f"_graft_{lane_a}_{lane_b}_{uuid.uuid4().hex[:6]}"
    graft_out = graft_dir / "last.txt"
    graft_patch = graft_dir / "patch.diff"
    graft_patch_tmp = graft_dir / f".patch-{uuid.uuid4().hex[:8]}.tmp"
    graft_cache = graft_dir / "candidate-cache.json"
    graft_lock = _lane_lock(graft_dir)
    graft_succeeded = False
    graft_simpler = False
    best = card["best"]["score"]
    objectives = card.get("objectives")
    pareto_eval = None
    dev_score = None
    val_score = None
    graft_files = []
    graft_lines = 0
    graft_meta_out = {}
    eff_clone = list(dict.fromkeys((card.get("race_clone") or []) + (meta_a.get("clone_paths") or []) + (meta_b.get("clone_paths") or [])))
    eff_link = list(dict.fromkeys((card.get("race_link") or []) + (meta_a.get("link_paths") or []) + (meta_b.get("link_paths") or [])))
    eff_excl = list(dict.fromkeys((card.get("race_exclude") or []) + (meta_a.get("exclude_globs") or []) + (meta_b.get("exclude_globs") or [])))
    try:
        git("worktree", "add", "--detach", str(graft_wt), base_commit, cwd=main_root)
        try:
            _hydrate_lane_worktree(main_root, card, graft_wt, eff_clone, eff_link, eff_excl)
            for lane_name, patch_file in ((lane_a, dir_a / "patch.diff"), (lane_b, dir_b / "patch.diff")):
                ap = subprocess.run(
                    ["git", "apply", "--index", "--3way", "--whitespace=nowarn", str(patch_file)],
                    cwd=graft_wt, capture_output=True, text=True,
                )
                unmerged = subprocess.run(["git", "ls-files", "-u"], cwd=graft_wt, capture_output=True, text=True).stdout.strip()
                if ap.returncode != 0 or unmerged:
                    raise Fail(
                        f"Graft conflict applying {lane_name!r} onto {lane_a}+{lane_b}: "
                        f"{(ap.stderr or ap.stdout or 'merge conflict').strip()}"
                    )
            git("reset", "-q", cwd=graft_wt)
            if card["lock"] and fingerprint(card["lock"], root=graft_wt) != card["fingerprint"]:
                raise Fail("Grafted patches modified locked files.")
            graft_files, graft_lines = diff_stats([graft_wt], base_root=graft_wt)
            _export_worktree_patch(graft_wt, graft_patch_tmp)
            graft_env = {
                "PYTHONDONTWRITEBYTECODE": "1",
                "HILLCLIMB_LANE": graft_lane,
                "HILLCLIMB_CACHE_FILE": str(graft_cache),
                "HILLCLIMB_CACHE_TOKEN": uuid.uuid4().hex,
            }
            if card.get("paired"):
                dev_score, _, dev_seconds = paired(
                    graft_dir, card, cache_env=graft_env, roots=[graft_wt],
                    last_out=graft_out, meta_out=graft_meta_out,
                )
            else:
                es_incumbent = card["best"].get("dev_score", best)
                es_cfg = (
                    (es_incumbent, card["direction"], threshold(card["min_gain"], es_incumbent))
                    if card.get("race_early_stop") and card["runs"] >= 3 and not objectives
                    else None
                )
                dev_score, _, dev_seconds = measure(
                    card["check"], card["runs"], card["timeout"], graft_out, card["score"], score_mode(card),
                    env=graft_env, cwd=graft_wt, early_stop=es_cfg, meta_out=graft_meta_out, objectives=objectives,
                )
            if objectives:
                cand_vals = graft_meta_out.get("objective_values") or {}
                pstate = hc_pareto.load_pareto(folder)
                if pstate is None:
                    raise Fail("pareto.json is missing for a multi-objective climb.")
                pareto_eval = hc_pareto.evaluate_candidate(pstate, cand_vals, 0, f"graft {lane_a} + {lane_b}")
                cand_single_hv = float(hc_pareto.compute_hypervolume([cand_vals], pstate["reference"], pstate.get("scales") or {}, objectives))
                if select_mode(card) != "dev":
                    if not card["paired"]:
                        dev_score = cand_single_hv
                elif pareto_eval["accepted"]:
                    dev_score = float(pareto_eval["new_hv"])
                elif not card["paired"]:
                    dev_score = cand_single_hv
            try:
                hc_telemetry.record_run_outputs(
                    graft_dir, graft_meta_out.get("run_outputs") or [],
                    step=0, commit=base_commit, lane=graft_lane,
                    direction=card["direction"],
                )
            except Exception:
                pass
            val_seconds = 0.0
            graft_val_raw = {}
            if card.get("val"):
                val_score, val_seconds = measure_val(card, cwd=graft_wt, raw_out=graft_val_raw)
            score = select_score(card, dev_score, val_score)
            seconds = dev_seconds + val_seconds
            failed = failing_guards(card["guards"], card["timeout"], env=graft_env, cwd=graft_wt)
            if failed:
                raise Fail(f"Grafted candidate failed guard: {failed[0]}\n{failed[1]}")
            if card.get("prefer_simpler"):
                try:
                    bc, ac = hc_archive.measure_diff_complexity(graft_wt, locked=card.get("lock") or [])
                    graft_simpler = hc_archive.is_strictly_simpler(bc, ac)
                except Exception:
                    graft_simpler = False
            os.replace(graft_patch_tmp, graft_patch)
        finally:
            graft_patch_tmp.unlink(missing_ok=True)
            graft_cache.unlink(missing_ok=True)
            _remove_lane_worktree(main_root, graft_wt)

        delta = score - best
        eps_tie = 1e-12 * max(1.0, abs(best))
        if objectives and select_mode(card) == "dev":
            is_winner = bool(pareto_eval and pareto_eval["accepted"])
            held = bool(
                graft_meta_out.get("objective_values")
                and card["best"].get("values")
                and hc_pareto.vectors_equal(graft_meta_out["objective_values"], card["best"]["values"], objectives)
            )
            if not is_winner and held and graft_simpler:
                is_winner = True
            why_no_win = None if is_winner else (pareto_eval.get("reason") if pareto_eval else "dominated")
        else:
            is_winner = better(card, score, best)
            held = (score >= best - eps_tie) if card["direction"] == "max" else (score <= best + eps_tie)
            why_no_win = None if is_winner else ("held best" if held else "no gain")
            if is_winner and card.get("stat_test"):
                st_res = _run_split_stat_test(folder, card, dev_score, val_score, best, graft_out, graft_val_raw.get("text", ""))
                if st_res is not None and st_res.get("sufficient") and not st_res.get("significant"):
                    is_winner = False
                    why_no_win = f"stat test ({st_res['method']}) not significant (p={st_res['p_value']:.4f}, n={st_res['n']})"
            if not is_winner and held and graft_simpler:
                is_winner = True
                why_no_win = None
        _, delta_summary = diff_check_outputs(folder / "best.txt", graft_out, card["direction"])
        graft_meta = {
            "lane": graft_lane,
            "climb": card["name"],
            "worktree": str(graft_wt),
            "base_commit": base_commit,
            "idea": f"graft({lane_a} + {lane_b})",
            "status": "winner" if is_winner else "checked",
            "phase": "done",
            "score": score,
            "dev_score": dev_score if val_score is not None else None,
            "val_score": val_score,
            "delta": round(delta, 6),
            "beats_best": is_winner,
            "held": held,
            "guards_ok": True,
            "why": why_no_win,
            "seconds": round(seconds, 2),
            "files": graft_files,
            "diff_lines": graft_lines,
            "delta_summary": delta_summary,
            "graft_parents": [lane_a, lane_b],
            "clone_paths": eff_clone,
            "link_paths": eff_link,
            "exclude_globs": eff_excl,
            "finished_at": time.time(),
            "pid": None,
        }
        if objectives and graft_meta_out.get("objective_values"):
            graft_meta["values"] = graft_meta_out["objective_values"]
            graft_meta["hypervolume"] = dev_score
        _write_lane_meta(graft_dir, graft_meta)
        graft_succeeded = True
    finally:
        graft_lock.close()
        if not graft_succeeded and not graft_existed and graft_dir.is_dir():
            shutil.rmtree(graft_dir, ignore_errors=True)

    result = {
        "lane": graft_lane,
        "lane_a": lane_a,
        "lane_b": lane_b,
        "score": score,
        "dev_score": dev_score,
        "val_score": val_score,
        "best": best,
        "delta": delta,
        "beats_best": is_winner,
        "seconds": round(seconds, 2),
        "patch": str(graft_patch),
        "complementarity": comp,
    }
    if getattr(args, "json", False):
        print(json.dumps(result, indent=2))
    else:
        split_info = _split_tag(card, dev_score, val_score)
        print(
            f"Graft {lane_a} + {lane_b} -> lane {graft_lane}: score {number(score)} "
            f"({_signed_delta(delta)} vs best {number(best)}, {seconds:.1f}s){split_info} "
            f"| complementary: only_a={len(comp['only_a'])}, only_b={len(comp['only_b'])}, both={len(comp['both'])}"
        )
        print(f"Combined patch saved: {graft_patch}")
        print(f"Promote with: python3 {os.path.abspath(__file__)} race promote {graft_lane} --name {card['name']}")


def cmd_archive(args):
    folder = resolve(args.name)
    card = load(folder)
    main_root = repo()
    archive = hc_archive.load_archive(folder)
    cells = archive.get("cells") or {}
    if args.archive_action == "list":
        if getattr(args, "json", False):
            print(json.dumps(archive, indent=2))
            return
        if not cells:
            print(f"Archive for {card['name']} is empty.")
            return
        print(f"MAP-Elites archive for {card['name']} ({len(cells)} cell(s), direction={card['direction']}):")
        ordered = sorted(
            cells.items(),
            key=lambda kv: (-float(kv[1].get("score", 0.0)) if card["direction"] == "max" else float(kv[1].get("score", 0.0))),
        )
        for key, entry in ordered:
            comp = entry.get("complexity") or {}
            lines = comp.get("lines", "?")
            regexes = comp.get("regexes", "?")
            idea = (entry.get("idea") or "")[:60]
            print(f"  {key:<24} score={number(entry['score']):>8}  step={entry.get('step', 0):<4}  {lines}L/{regexes}re  {idea}")
        return
    if args.archive_action == "checkout":
        cell = args.cell
        if cell not in cells:
            raise Fail(f"Archive cell {cell!r} not found. Available: {', '.join(sorted(cells)) or '(none)'}")
        if card.get("repos"):
            raise Fail("archive checkout currently supports single-repo climbs only.")
        if git("branch", "--show-current", cwd=main_root) != card["branch"]:
            raise Fail(f"Switch {main_root} to {card['branch']} first.")
        if dirty([main_root]):
            raise Fail("Working tree has uncommitted changes. Commit or discard them before archive checkout.")
        entry = cells[cell]
        tree_sha = entry.get("tree")
        if not tree_sha:
            raise Fail(f"Archive cell {cell!r} is missing a git tree reference.")
        git("clean", "-fdq", cwd=main_root)
        git("read-tree", "-u", "--reset", tree_sha, cwd=main_root)
        if card["lock"]:
            # Preserve current HEAD's locked check files so pre-relock archive stepping stones remain usable.
            for lp in card["lock"]:
                if lp.rstrip("/") == ".":
                    continue
                if subprocess.run(["git", "cat-file", "-e", f"HEAD:{lp}"], cwd=main_root, capture_output=True).returncode == 0:
                    subprocess.run(["git", "checkout", "HEAD", "--", lp], cwd=main_root, capture_output=True)
        git("reset", "-q", cwd=main_root)
        if card["lock"] and fingerprint(card["lock"], root=main_root) != card["fingerprint"]:
            undo(card)
            raise Fail(f"Archive cell {cell!r} conflicts with current locked files; checkout reverted.")
        print(f"Checked out archive cell {cell!r} (score {number(entry['score'])}, step {entry.get('step', 0)}) into working tree.")
        return


def cmd_attest(args):
    folder = resolve(args.name)
    card = load(folder)
    roots = checkouts(card)
    cur_branch = git("branch", "--show-current")
    if cur_branch != card["branch"]:
        raise Fail(f"Refusing to sign attestation off-branch: current branch is {cur_branch!r}, expected {card['branch']!r}.")
    if dirty(roots):
        raise Fail("Refusing to sign attestation on a dirty working tree. Commit or discard uncommitted changes first.")
    log = rows(folder)
    holdouts = [r for r in log if r["kind"] == "holdout"]
    win_holdouts = _post_relock_holdouts(log)
    since_h = kept_since_holdout(log)
    has_ht = _has_holdout_target(card)
    ht_met_now = holdout_reached(card, holdouts, log) if has_ht else None
    head_sha = git("rev-parse", "HEAD")
    best_commit = card.get("best", {}).get("commit")
    head_mismatch = bool(best_commit and head_sha != best_commit)

    # Compute strict integrity flags consistent with cmd_audit --strict
    leaks = scan_case_id_leaks(card, folder)
    overfit_warn = holdout_transfer_warning(card, win_holdouts)
    low_tr_warn = low_transfer_warning(card, win_holdouts, min_ratio=LOW_TRANSFER_RATIO)
    gen_stats = audit_diff_generalization(card)
    trajectory = holdout_trajectory_introspection(card, win_holdouts)
    plateau_warn = trajectory["plateau_warning"]
    h_gain = (
        ((win_holdouts[-1]["score"] - win_holdouts[0]["score"]) if card["direction"] == "max" else (win_holdouts[0]["score"] - win_holdouts[-1]["score"]))
        if len(win_holdouts) >= 2
        else None
    )
    win_dev_gain = (card["best"]["score"] - card["baseline"]) if card["direction"] == "max" else (card["baseline"] - card["best"]["score"])
    if len(win_holdouts) >= 2:
        v0, v1 = win_holdouts[0].get("visible"), win_holdouts[-1].get("visible")
        if isinstance(v0, (int, float)) and isinstance(v1, (int, float)) and abs(v1 - v0) > 1e-9:
            win_dev_gain = (v1 - v0) if card["direction"] == "max" else (v0 - v1)
    transfer_ratio = _normalized_transfer_ratio(card, win_holdouts, win_dev_gain, h_gain)
    bloat_warn = (
        transfer_ratio is not None
        and transfer_ratio < 0.40
        and (gen_stats["added_regexes"] >= 12 or gen_stats["added_prod_lines"] >= 1200)
    )
    ht_unmet_warn = (has_ht and not ht_met_now)
    stale_bar_holdout = bool(
        card.get("holdout")
        and not has_ht
        and card.get("target") is not None
        and reached(card, card["best"]["score"])
        and (not holdouts or since_h > 0)
    )
    lock_bad = False
    if card.get("lock"):
        try:
            lock_bad = fingerprint(card["lock"]) != card.get("fingerprint")
        except Fail:
            lock_bad = True
    vault_dir = _vault_dir_for(card)
    receipt_warn = _verify_all_vault_receipts(card, holdouts, head_sha, since_h)

    strict_findings = []
    if head_mismatch:
        strict_findings.append(f"HEAD ({head_sha[:8]}) does not match verified best commit ({best_commit[:8]})")
    if lock_bad:
        strict_findings.append("locked files modified")
    if receipt_warn:
        strict_findings.append(f"holdout receipt invalid: {receipt_warn}")
    if _has_stale_post_relock_holdout(card, log):
        strict_findings.append("stale post-relock holdout")
    elif stale_bar_holdout:
        strict_findings.append("stale holdout at bar")
    if leaks:
        strict_findings.append(f"{len(leaks)} case-ID leak(s)")
    if ht_unmet_warn:
        strict_findings.append("holdout target not met")
    if overfit_warn:
        strict_findings.append("overfit warning")
    if not getattr(args, "allow_low_transfer", False):
        if low_tr_warn:
            strict_findings.append("low transfer warning")
        if bloat_warn:
            strict_findings.append("narrow heuristic bloat warning")
        if plateau_warn:
            strict_findings.append("holdout plateau warning")

    try:
        key = hc_attest.resolve_signing_key(card, key_env=args.key_env, vault_dir=vault_dir)
    except (ValueError, FileNotFoundError) as exc:
        raise Fail(str(exc))

    if args.out:
        raw_out_p = Path(args.out).expanduser()
        out_path = raw_out_p.resolve() if raw_out_p.is_absolute() else (_ORIG_CWD / raw_out_p).resolve()
    else:
        out_path = folder / "attestation.json"
    repo_res = repo().resolve()
    rel_out = None
    try:
        cand_rel = out_path.relative_to(repo_res).as_posix()
        if cand_rel and not cand_rel.startswith(".hill-climb/") and not cand_rel.startswith(".git/"):
            rel_out = cand_rel
    except ValueError:
        rel_out = None
    content_tree_sha = hc_attest.compute_content_tree_sha(repo_res, exclude_paths=[rel_out] if rel_out else None, ref=head_sha)

    payload = {
        "repo": repo().name,
        "climb": card["name"],
        "branch": card.get("branch"),
        "commit_sha": head_sha,
        "content_tree_sha": content_tree_sha,
        "base_sha": card.get("start_commit"),
        "lock_fingerprint": card.get("fingerprint"),
        "direction": card.get("direction"),
        "baseline_score": card.get("baseline"),
        "best_score": card["best"]["score"],
        "target": card.get("target"),
        "holdout_score": holdouts[-1]["score"] if holdouts else None,
        "holdout_target": card.get("holdout_target"),
        "holdout_target_met": ht_met_now,
        "kept_since_holdout": since_h,
        "strict_audit_clean": len(strict_findings) == 0,
        "audit_findings_count": len(strict_findings),
        "audit_findings": strict_findings,
    }
    if rel_out is not None:
        payload["attestation_path"] = rel_out
    signed = hc_attest.sign_attestation(payload, key)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(signed, indent=2) + "\n", encoding="utf-8")
    if getattr(args, "json", False):
        print(json.dumps(signed, indent=2))
    else:
        print(
            f"Signed attestation written: {out_path} "
            f"(commit={head_sha[:8]}, best={number(card['best']['score'])}, "
            f"holdout={number(holdouts[-1]['score']) if holdouts else 'n/a'}, "
            f"strict_audit_clean={signed['strict_audit_clean']})"
        )


def cmd_telemetry(args):
    folder = resolve(args.name)
    card = load(folder)
    report = hc_telemetry.analyze_telemetry(folder)
    if getattr(args, "json", False):
        print(json.dumps(report, indent=2))
        return
    print(f"Telemetry for {card['name']}: {report['total_cases']} case(s), {report['total_records']} record(s)")
    if report["flaky_cases"]:
        print("  Flaky (quarantined): " + ", ".join(report["flaky_cases"]))
    if report["failure_clusters"]:
        print("  Failure clusters:")
        for c in report["failure_clusters"]:
            print(f"    - {c['error_class']}: {c['count']} ({', '.join(c['cases'][:6])})")
    if report["complementary_lanes"]:
        print("  Complementary race lanes:")
        for cl in report["complementary_lanes"]:
            print(
                f"    - {cl['lanes'][0]} + {cl['lanes'][1]}: "
                f"only_a={len(cl['only_a'])}, only_b={len(cl['only_b'])}, combined_fixed={cl['combined_fixed']}"
            )


def cmd_preflight_adversarial(args):
    check_cmd = args.check
    baseline = args.baseline
    direction = args.direction
    score_pattern = None
    score_mode = "numeric"
    objectives = None
    baseline_values = None
    run_cwd = Path.cwd()
    if getattr(args, "name", None):
        repo_dir = repo()
        run_cwd = repo_dir
        folder = resolve(args.name)
        card = load(folder)
        if not check_cmd:
            checks = card.get("check")
            if isinstance(checks, list) and checks:
                check_cmd = checks if len(checks) > 1 else checks[0]
            elif isinstance(checks, str):
                check_cmd = checks
        if baseline is None:
            baseline = float(card.get("best", {}).get("score", card.get("baseline", 0.0)))
        if not args.direction:
            direction = card.get("direction") or "max"
        score_pattern = card.get("score")
        score_mode = card.get("score_mode") or "numeric"
        objectives = card.get("objectives")
        if objectives:
            pstate = hc_pareto.load_pareto(folder)
            if pstate and pstate.get("frontier"):
                baseline_values = pstate["frontier"][0].get("values")
    if not check_cmd or baseline is None:
        raise Fail("Provide --check and --baseline (or --name <climb> to load them from card.json).")
    direction = direction or "max"
    report = hc_adversarial.run_adversarial_preflight(
        check_cmd,
        baseline=float(baseline),
        direction=direction,
        timeout=int(args.timeout),
        cwd=run_cwd,
        score_pattern=score_pattern,
        score_mode=score_mode,
        objectives=objectives,
        baseline_values=baseline_values,
    )
    if getattr(args, "json", False):
        print(json.dumps(report, indent=2))
    else:
        status = "HARDENED" if report["hardened"] else f"VULNERABLE ({len(report['exploits_found'])} exploit(s))"
        print(f"Adversarial preflight: {status} ({report['probes_run']} probes vs baseline {number(report['baseline'])})")
        for exp in report["exploits_found"]:
            print(f"  EXPLOIT [{exp['probe']}]: {exp['reason']}")
    if not report["hardened"]:
        sys.exit(1)


def cmd_check_invariance(args):
    report = hc_adversarial.run_metamorphic_invariance(
        args.cases,
        cmd=args.cmd,
        max_drop=float(args.max_drop),
        timeout=int(args.timeout),
        cwd=Path.cwd(),
    )
    if getattr(args, "json", False):
        print(json.dumps(report, indent=2))
    else:
        status = "INVARIANT" if report["invariant"] else "BRITTLE"
        print(
            f"Metamorphic invariance: {status} "
            f"(base={report['base_accuracy']:.3f}, perturbed={report['perturbed_accuracy']:.3f}, "
            f"drop={report['drop']:.3f} <= max_drop={report['max_drop']:.3f})"
        )
        for f in report["failures"][:8]:
            print(f"  FAIL {f['case']} [{f['variant']}]: expected={f['expected']!r}, got={f['perturbed_pred']!r}")
    if not report["invariant"]:
        sys.exit(1)


def cmd_pareto(args):
    folder = resolve(args.name)
    card = load(folder)
    pstate = hc_pareto.load_pareto(folder)
    if pstate is None:
        raise Fail(f"Climb {card['name']!r} has no Pareto frontier (initialize with --objectives).")
    objectives = pstate.get("objectives") or []
    frontier = pstate.get("frontier") or []
    if args.pareto_action == "list":
        if getattr(args, "json", False):
            print(json.dumps(pstate, indent=2))
            return
        print(f"Pareto frontier for {card['name']} ({len(frontier)} point(s), hypervolume={number(pstate['hypervolume'])}):")
        for pt in sorted(frontier, key=lambda item: int(item.get("step", 0))):
            vals = hc_pareto.format_values(pt.get("values") or {}, objectives)
            sha = (pt.get("commit") or "")[:8]
            idea = (pt.get("idea") or "")[:56]
            print(f"  step {pt.get('step', 0):<4} {sha:<9} {vals}  | {idea}")
        return
    if args.pareto_action == "select":
        if card.get("repos"):
            raise Fail("pareto select currently supports single-repo climbs only.")
        main_root = repo()
        if git("branch", "--show-current", cwd=main_root) != card["branch"]:
            raise Fail(f"Switch {main_root} to {card['branch']} first.")
        if dirty([main_root]):
            raise Fail("Working tree has uncommitted changes. Commit or discard them before pareto select.")
        target_sel = str(args.point).strip()
        match = None
        for pt in frontier:
            if str(pt.get("step")) == target_sel:
                match = pt
                break
        if match is None and len(target_sel) >= 4:
            for pt in frontier:
                if pt.get("commit") and pt["commit"].startswith(target_sel):
                    match = pt
                    break
        if match is None:
            avail = ", ".join(str(pt.get("step")) for pt in frontier)
            raise Fail(f"Frontier point {target_sel!r} not found. Available steps: {avail}")
        ref_tree = match.get("tree") or match.get("commit")
        if not ref_tree:
            raise Fail(f"Frontier point step {match.get('step')} has no stored git tree/commit.")
        git("clean", "-fdq", cwd=main_root)
        git("read-tree", "-u", "--reset", ref_tree, cwd=main_root)
        git("reset", "-q", cwd=main_root)
        if card["lock"] and fingerprint(card["lock"], root=main_root) != card["fingerprint"]:
            undo(card)
            raise Fail(f"Frontier point step {match['step']} conflicts with current locked files; selection reverted.")
        did_commit = False
        if dirty([main_root]):
            commit([main_root], f"climb({card['name']}): pareto select step {match['step']}")
            did_commit = True
        new_commit = git("rev-parse", "HEAD", cwd=main_root)
        card["best"]["commit"] = new_commit
        card["best"]["values"] = match.get("values")
        card["best"]["pareto_selected"] = True
        sel_single_hv = float(
            hc_pareto.compute_hypervolume([match.get("values") or {}], pstate["reference"], pstate.get("scales") or {}, objectives)
        )
        if card.get("val"):
            sel_val_raw = {}
            try:
                sel_val_score, _ = measure_val(card, pstate=pstate, raw_out=sel_val_raw)
                card["best"]["dev_score"] = sel_single_hv
                card["best"]["val_score"] = sel_val_score
                card["best"]["score"] = select_score(card, sel_single_hv, sel_val_score)
                if sel_val_raw.get("text"):
                    hashed_v = _hashed_val_case_lines(sel_val_raw["text"])
                    if hashed_v:
                        (folder / ".val-scores.txt").write_text(hashed_v, encoding="utf-8")
            except Fail:
                card["best"]["score"] = sel_single_hv
        else:
            card["best"]["score"] = sel_single_hv
        save(folder, card)
        saved_out = folder / "frontier_outputs" / f"step-{match['step']}.txt"
        if saved_out.is_file():
            shutil.copyfile(saved_out, folder / "best.txt")
        else:
            try:
                measure(
                    card["check"], 1, card["timeout"], folder / "best.txt",
                    card["score"], score_mode(card), objectives=objectives,
                )
            except Fail:
                pass
        if did_commit:
            log_now = rows(folder)
            next_step = sum(1 for r in log_now if r.get("kind") == "step") + 1
            card["best"]["step"] = next_step
            save(folder, card)
            append(folder, {
                "kind": "step",
                "step": next_step,
                "result": "kept",
                "score": card["best"]["score"],
                "values": match.get("values"),
                "commit": new_commit,
                "idea": f"pareto select step {match['step']}",
                "gain": False,
            })
        vals = hc_pareto.format_values(match.get("values") or {}, objectives)
        print(f"Selected Pareto frontier step {match['step']} ({vals}).")
        return


def cmd_discover(args):
    target_dir = Path(args.dir).resolve() if getattr(args, "dir", None) else (_ORIG_CWD if not (Path.cwd() / ".git").exists() else repo())
    info = hc_forge.discover_repo(target_dir)
    if getattr(args, "json", False):
        print(json.dumps(info, indent=2))
        return
    print(f"Repo: {info['directory']}")
    print(f"Stack: {', '.join(info['languages'])}  |  Recommended kind: {info['recommended_kind']}")
    if info["guards"]:
        print(f"Guards: {', '.join(info['guards'])}")
    if info["datasets"]:
        print(f"Datasets ({len(info['datasets'])}): {', '.join(info['datasets'][:6])}")
    print("\nReady-to-run Climb Blueprints:")
    for bp in info["blueprints"]:
        print(f"  [{bp['id']}] {bp['title']}")
        print(f"    {bp['why']}")
        print(f"    $ {bp['command']}")


def cmd_forge(args):
    target_dir = Path(args.dir).resolve() if getattr(args, "dir", None) else repo()
    res = hc_forge.forge_climb(
        target_dir,
        name=args.name,
        kind=args.kind,
        goal=getattr(args, "goal", None),
        dataset=getattr(args, "dataset", None),
        group_key=getattr(args, "group_key", None),
        candidate_cmd=getattr(args, "candidate", None),
        vault_dir=getattr(args, "vault", None),
        apply=bool(getattr(args, "apply", False)),
    )
    if getattr(args, "json", False):
        print(json.dumps(res, indent=2))
        return
    sc = res["split_counts"]
    status = "Forged & written" if res["applied"] else "Dry-run preview (pass --apply to write files)"
    print(f"{status}: {res['name']} ({res['title']})")
    print(f"3-Split: dev={sc['dev']}, val={sc['val']}, holdout={sc['holdout']} (group_key={sc['group_key'] or 'row'}, leaked_groups={sc['leaked_groups']})")
    print(f"Vault:   {res['vault_dir']}")
    if res["files_written"]:
        print(f"Files:   {', '.join(res['files_written'])}")
    print(f"\nStart climbing:\n  {res['init_command']}")


def cmd_next(args):
    folder = resolve(args.name)
    card = load(folder)
    log = rows(folder)
    holdouts = [r for r in log if r["kind"] == "holdout"]
    steps = [r for r in log if r["kind"] == "step"]
    since_h = kept_since_holdout(log)
    bar_hit = bar_fully_reached(card, card["best"]["score"], holdouts, log)
    hc_warn = holdout_checkpoint_warning(card, log)
    th = detect_thrash(steps, card["best"]["step"])
    since_gain = len(steps) - card["best"]["step"]
    ov_warn = holdout_transfer_warning(card, holdouts)
    low_tr_warn = low_transfer_warning(card, holdouts)
    traj = holdout_trajectory_introspection(card, holdouts)
    plat_warn = traj.get("plateau_warning")
    gap_warn = traj.get("gap_widening_warning")
    h_gain = (
        ((holdouts[-1]["score"] - holdouts[0]["score"]) if card["direction"] == "max" else (holdouts[0]["score"] - holdouts[-1]["score"]))
        if len(holdouts) >= 2
        else None
    )
    win_dev_gain = (card["best"]["score"] - card["baseline"]) if card["direction"] == "max" else (card["baseline"] - card["best"]["score"])
    if len(holdouts) >= 2:
        v0, v1 = holdouts[0].get("visible"), holdouts[-1].get("visible")
        if isinstance(v0, (int, float)) and isinstance(v1, (int, float)) and abs(v1 - v0) > 1e-9:
            win_dev_gain = (v1 - v0) if card["direction"] == "max" else (v0 - v1)
    tr_ratio = _normalized_transfer_ratio(card, holdouts, win_dev_gain, h_gain) if h_gain is not None else None
    ht_met = holdout_reached(card, holdouts, log) if _has_holdout_target(card) else None
    comp = hc_compass.build_compass(
        folder,
        card,
        log,
        bar_reached=bar_hit,
        kept_since_holdout=since_h,
        holdout_checkpoint_due=bool(hc_warn),
        stall=since_gain >= STALL and not bar_hit,
        thrash_msg=th["message"] if th else None,
        overfit_warning=ov_warn,
        low_transfer_warning=low_tr_warn,
        plateau_warning=plat_warn,
        gap_warning=gap_warn,
        holdout_target_met=ht_met,
        transfer_ratio=tr_ratio,
    )
    if getattr(args, "json", False):
        print(json.dumps(comp, indent=2))
        return
    print(hc_compass.format_compass_text(comp))


def cmd_ablate(args):
    folder = resolve(args.name)
    card = load(folder)
    roots = checkouts(card)
    main_root = roots[0]
    base_ref = card.get("start_commit") or card.get("base")
    if not base_ref:
        raise Fail("Climb has no recorded start_commit/base to ablate against.")
    eval_cache = hc_turbo.EvalCache(folder, enabled=True)
    lock_fp_str = str(card.get("fingerprint") or "")
    objectives = card.get("objectives")
    pstate = hc_pareto.load_pareto(folder) if objectives else None
    base_dev = float(card["best"].get("dev_score", card["best"]["score"]))
    base_val = card["best"].get("val_score")
    base_val_f = float(base_val) if isinstance(base_val, (int, float)) else None

    def _eval_wt(wt: Path):
        wt_fp = hc_turbo.compute_working_tree_fingerprint([wt])
        if card["guards"]:
            g_fail = failing_guards(card["guards"], card["timeout"], cwd=wt, cache=eval_cache, tree_fp=wt_fp, lock_fp=lock_fp_str)
            if g_fail:
                return base_dev, base_val_f, False
        meta = {}
        dev_s, _, _ = measure(
            card["check"], 1, card["timeout"], None, card["score"], score_mode(card),
            cwd=wt, meta_out=meta, objectives=objectives, score_format=card.get("score_format"),
            direction=card["direction"], eval_cache=eval_cache, tree_fp=wt_fp, lock_fp=lock_fp_str,
        )
        if objectives and pstate is not None:
            cand_vals = meta.get("objective_values") or {}
            dev_s = float(hc_pareto.compute_hypervolume([cand_vals], pstate["reference"], pstate.get("scales") or {}, objectives))
        val_s = None
        if card.get("val"):
            val_s, _ = measure_val(card, cwd=wt, pstate=pstate, eval_cache=eval_cache, tree_fp=wt_fp, lock_fp=lock_fp_str)
        return float(dev_s), (float(val_s) if val_s is not None else None), True

    report = hc_generalize.ablate_diff_files(
        repo_root=main_root,
        base_ref=base_ref,
        locked_paths=card.get("lock") or [],
        eval_fn=_eval_wt,
        direction=card["direction"],
        select_on=select_mode(card),
        baseline_dev=base_dev,
        baseline_val=base_val_f,
    )
    if getattr(args, "apply", False) and report["prunable_files"]:
        for rel in report["prunable_files"]:
            in_base = subprocess.run(["git", "cat-file", "-e", f"{base_ref}:{rel}"], cwd=main_root, capture_output=True).returncode == 0
            if in_base:
                git("checkout", base_ref, "--", rel, cwd=main_root)
            else:
                target_f = main_root / rel
                if target_f.exists():
                    target_f.unlink()
        report["applied"] = True
    else:
        report["applied"] = False
    if getattr(args, "json", False):
        print(json.dumps(report, indent=2))
        return
    print(f"Counterfactual Ablation ({card['name']}, {report['files_tested']} file(s) tested):")
    for r in report["results"]:
        tag = "PRUNABLE" if r.get("prunable") else ("ERROR" if r.get("error") else "KEEP")
        ov = " [DEV-ONLY OVERFIT]" if r.get("dev_only_overfit") else ""
        print(f"  [{tag:8s}] {r['file']} ({r.get('diff_lines', 0)}L) dev={r.get('dev_without')} val={r.get('val_without')}{ov}")
    if report["prunable_files"]:
        print(f"Prunable bloat: {len(report['prunable_files'])} file(s), {report['total_prunable_lines']} line(s).{' Reverted in working tree — run climb.py try --fix.' if report['applied'] else ' Re-run with --apply to prune.'}")
    else:
        print("No zero-gain bloat files detected.")


def cmd_stress_test(args):
    cases_path = Path(args.cases)
    if not cases_path.is_absolute():
        cases_path = (_ORIG_CWD / cases_path).resolve()
    if not cases_path.is_file():
        raise Fail(f"Cases file does not exist: {cases_path}")
    report = hc_generalize.run_zero_holdout_stress_test(
        cases_path, args.cmd, max_drop=float(args.max_drop), timeout=int(args.timeout), cwd=_ORIG_CWD,
    )
    if getattr(args, "json", False):
        print(json.dumps(report, indent=2))
    else:
        verdict = "STABLE" if report["stable"] else "FRAGILE"
        print(f"Zero-Holdout Stress Test: {verdict} (stability={report['stability_score']:.3f}, boundary={report['boundary_pass_rate']:.2f}, invariance_drop={report['invariance'].get('drop', 0.0):.3f})")
    if not report["stable"]:
        sys.exit(1)


def cmd_cache(args):
    folder = resolve(args.name)
    cache = hc_turbo.EvalCache(folder, enabled=True)
    action = getattr(args, "cache_action", "status") or "status"
    if action == "clear":
        removed = cache.clear()
        payload = {"climb": folder.name, "cleared": removed}
    else:
        payload = {"climb": folder.name, **cache.stats()}
    if getattr(args, "json", False):
        print(json.dumps(payload, indent=2))
        return
    if action == "clear":
        print(f"Cleared {payload['cleared']} cached evaluation(s) for {folder.name}.")
    else:
        print(
            f"EvalCache ({folder.name}): {payload['entries']} entries | "
            f"{payload['hits']} hits / {payload['misses']} misses ({round(payload['hit_rate'] * 100)}% hit rate) | "
            f"{payload['seconds_saved']}s saved"
        )


def cmd_cassette(args):
    folder = resolve(args.name)
    db_path = folder / hc_cassette.CASSETTE_FILE
    action = getattr(args, "cassette_action", "status") or "status"
    ns = getattr(args, "namespace", None)
    if action == "clear":
        removed = hc_cassette.clear(db_path, namespace=ns)
        payload = {"climb": folder.name, "cleared": removed, "namespace": ns}
    else:
        payload = {"climb": folder.name, **hc_cassette.stats(db_path)}
    if getattr(args, "json", False):
        print(json.dumps(payload, indent=2))
        return
    if action == "clear":
        scope = f" namespace={ns!r}" if ns else ""
        print(f"Cleared {payload['cleared']} cassette entry(ies){scope} for {folder.name}.")
    else:
        print(
            f"Cassette ({folder.name}): {payload['entries']} entries | "
            f"{payload['hits']} hits / {payload['misses']} misses ({round(payload['hit_rate'] * 100)}% hit rate) | "
            f"{payload['seconds_saved']}s saved | env={hc_cassette.CASSETTE_ENV_VAR}"
        )
        for name_ns, info in (payload.get("namespaces") or {}).items():
            print(f"  {name_ns:<20} {info['entries']:>5} entries  ({info['hits']} hits)")


def cmd_diagnose(args):
    folder = resolve(args.name)
    card = load(folder)
    log = rows(folder)
    report = hc_diagnose.diagnose_climb(folder, card, log)
    report["cassette"] = hc_cassette.stats(folder / hc_cassette.CASSETTE_FILE)
    if getattr(args, "json", False):
        print(json.dumps(report, indent=2))
        return
    tgt_str = f" (target {number(report['target'])})" if report.get("target") is not None else ""
    print(
        f"Diagnose {report['climb']}: best={number(report['best_score'])}{tgt_str}"
        f" | avg={report['avg_step_seconds']:.1f}s/step"
        f" | cases: {report['pass_count']} pass, {report['partial_count']} partial, {report['fail_count']} fail (of {report['total_cases']})"
    )
    if report["buckets"]:
        print("\nRemaining Misses (Pareto):")
        for b in report["buckets"][:8]:
            samples = ", ".join(b["sample_ids"][:4])
            print(f"  {b['count']:>3} ({b['share_pct']:>5.1f}%)  {b['bucket']:<34}  e.g. {samples}")
    else:
        print("\nNo per-case misses parsed from best.txt (print one `case_id: status` line per case for automatic Pareto bucketing).")
    if report["stubborn_cases"]:
        print(f"\nStubborn misses ({len(report['stubborn_cases'])}): {', '.join(report['stubborn_cases'][:8])}")
    if report["flaky_cases"]:
        print(f"Flaky cases ({len(report['flaky_cases'])}): {', '.join(report['flaky_cases'][:8])}")
    cas = report["cassette"]
    if report["avg_step_seconds"] >= 45.0 and not cas["entries"]:
        print(
            f"\nSpeed unlock: checks average {report['avg_step_seconds']:.0f}s with 0 cassette entries — "
            f"wrap HTTP/search/API calls with `hc.cassette.Cassette()` (auto-wired via `{hc_cassette.CASSETTE_ENV_VAR}`, bypassed on holdout)."
        )
    sn_warn = small_n_suitability_warning(folder, card)
    if sn_warn:
        print(f"\n{sn_warn}")
    peak_warn = holdout_peak_regression_warning(card, _post_relock_holdouts(log))
    if peak_warn:
        print(peak_warn)
    arch_mode_warn = architecture_mode_warning(card, log)
    if arch_mode_warn:
        print(arch_mode_warn)
    if report["lane_suggestions"]:
        print("\nRecommended orthogonal race lanes (keep each <150 lines):")
        for s in report["lane_suggestions"]:
            print(f"  {s['lane']:<22} {s['brief']}")
        if report.get("race_cmd"):
            print(f"Start: {report['race_cmd']}")


def cmd_race_run(args):
    folder = resolve(args.name)
    card = load(folder)
    lanes_dir = folder / "lanes"
    if not lanes_dir.is_dir():
        raise Fail(f"No active race lanes for {card['name']}. Start lanes first with: climb.py race start <lane...>")
    requested = list(getattr(args, "lanes", None) or [])
    if not requested or getattr(args, "all", False):
        requested = sorted(
            child.name for child in lanes_dir.iterdir()
            if child.is_dir() and not child.name.startswith("_") and not child.name.startswith("graft-")
        )
    if not requested:
        raise Fail(f"No active race lanes found for {card['name']}.")
    default_idea = getattr(args, "idea", None)
    max_workers = max(1, min(int(getattr(args, "parallel", MAX_RACE_LANES) or MAX_RACE_LANES), MAX_RACE_LANES))
    use_asha = bool(getattr(args, "asha", False))

    def _run_lane(lane_name):
        lane_dir = lanes_dir / lane_name
        existing_meta = _read_lane_meta(lane_dir) or {}
        lane_idea = default_idea or existing_meta.get("idea")
        lane_idea = lane_idea or f"parallel lane {lane_name}"
        cmd = [
            sys.executable, "-B", os.path.abspath(__file__),
            "race", "check", lane_name, lane_idea, "--name", card["name"],
        ]
        env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
        if use_asha:
            env["HILLCLIMB_ASHA"] = "1"
        t0 = time.monotonic()
        proc = subprocess.run(cmd, cwd=str(repo()), env=env, capture_output=True, text=True)
        took = round(time.monotonic() - t0, 3)
        meta = _read_lane_meta(lane_dir) or {}
        return {
            "lane": lane_name,
            "ok": proc.returncode == 0,
            "score": meta.get("score"),
            "beats_best": bool(meta.get("beats_best")),
            "status": meta.get("status") or ("checked" if proc.returncode == 0 else "failed"),
            "seconds": took,
            "stdout": proc.stdout.strip(),
            "stderr": proc.stderr.strip(),
        }

    t_all = time.monotonic()
    lane_results = hc_turbo.run_parallel_tasks(requested, _run_lane, max_workers=max_workers)
    wall_sec = round(time.monotonic() - t_all, 3)
    reverse = card["direction"] == "max"
    lane_results.sort(
        key=lambda r: (
            not r["beats_best"],
            r["score"] is None,
            -(r["score"] or 0.0) if reverse else (r["score"] or 0.0),
            r["lane"],
        )
    )
    graft_result = None
    if getattr(args, "auto_graft", False):
        tel = hc_telemetry.analyze_telemetry(folder)
        comp = tel.get("complementary_lanes") or []
        if comp:
            la, lb = comp[0]["lanes"][0], comp[0]["lanes"][1]
            g_proc = subprocess.run(
                [sys.executable, "-B", os.path.abspath(__file__), "race", "graft", la, lb, "--name", card["name"], "--json"],
                cwd=str(repo()), capture_output=True, text=True,
            )
            if g_proc.returncode == 0 and g_proc.stdout.strip().startswith("{"):
                try:
                    graft_result = json.loads(g_proc.stdout)
                except ValueError:
                    graft_result = None
    payload = {
        "climb": card["name"],
        "parallel": max_workers,
        "wall_seconds": wall_sec,
        "lanes": lane_results,
        "auto_graft": graft_result,
    }
    if getattr(args, "json", False):
        print(json.dumps(payload, indent=2))
        return
    print(f"Parallel race run ({card['name']}, {len(lane_results)} lanes in {wall_sec}s wall time):")
    for r in lane_results:
        badge = "WINNER" if r["beats_best"] else r["status"].upper()
        print(f"  {r['lane']:18s} [{badge:8s}] score={r['score']} ({r['seconds']}s)")
    if graft_result:
        print(f"Auto-grafted complementary pair -> {graft_result.get('lane')} score={graft_result.get('score')} (beats_best={graft_result.get('beats_best')})")


def cmd_race(args):
    dispatch = {
        "start": cmd_race_start,
        "check": cmd_race_check,
        "run": cmd_race_run,
        "status": cmd_race_status,
        "promote": cmd_race_promote,
        "clean": cmd_race_clean,
        "graft": cmd_race_graft,
    }
    dispatch[args.race_action](args)


def parse(argv):
    parser = argparse.ArgumentParser(prog="climb.py", description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    init = sub.add_parser("init", help="write the card, measure the baseline, start the branch")
    init.add_argument("name")
    init.add_argument("--goal", required=True)
    init.add_argument("--check", action="append", required=True,
                      help="command that prints the score (repeatable: they run at once and their scores add)")
    init.add_argument("--probe", help="optional fast (<15s) pre-check command on missed cases that runs before slow full checks on every try")
    init.add_argument("--probe-target", type=float, default=None, help="fail fast if --probe score regresses below this value (above for min direction)")
    init.add_argument("--val", help="optional blind aggregate-only steering validation command (3-split setup: last line must be the score; never written to last.txt)")
    init.add_argument("--select-on", choices=list(SELECT_MODES), default="dev",
                      help="which split selects Keep/Discard on every try/race: dev (default), val (blind validation — discards dev-only hacks), or min (worst of dev and val — crushes dev-val gap)")
    init.add_argument("--serial-splits", action="store_true",
                      help="run --check (dev) and --val sequentially instead of in parallel (enables fail-fast --val skip under --select-on min)")
    init.add_argument("--allow-small-noisy", action="store_true",
                      help="allow initializing a small-N (<25 cases) slow (>=20s) climb despite high jitter risk")
    init.add_argument("--score", action="append",
                      help="regex for the score in the check output, like '(\\d+) failed'; one for all checks or one per check; the matches on the last matching line add up; a missing match fails the run under numeric and reads as 0 under failure-count")
    init.add_argument("--score-mode", choices=list(SCORE_MODES), default=None,
                      help="numeric (the default for a new climb): a missing match, a nonzero exit, or a non-finite "
                           "number is a failed run and cannot win; failure-count: a successful run with no match counts 0 "
                           "failures, which suits a pytest-style count")
    init.add_argument("--score-format", choices=list(hc_universal.SUPPORTED_FORMATS), default=None,
                      help="universal verifier output parser (auto, junit, pytest, jest, tap, go, cargo, lighthouse, jsonl, numeric) — zero custom eval script required")
    init.add_argument("--slice-floor", type=float, default=None,
                      help="Group-DRO minimum pass rate (0..1) that EVERY category/slice must maintain to keep an edit")
    init.add_argument("--repo", action="append", help="another git checkout the climb edits (repeatable)")
    init.add_argument("--direction", choices=["max", "min"], default=None,
                      help="score direction: max or min (optional when --objectives is provided)")
    init.add_argument("--objectives",
                      help="comma-separated multi-objective spec for Pareto hypervolume climbing, e.g. 'accuracy:max,latency_ms:min'")
    init.add_argument("--guard", action="append", help="command that must exit 0 (repeatable)")
    init.add_argument("--target", help="the bar that means done, a number or a factor like 2x")
    init.add_argument("--holdout-target", help="required blind holdout bar (BAR REACHED will NOT fire on dev/selection alone until blind holdout meets this target)")
    init.add_argument("--after", choices=["stop", "raise"], default="stop", help="what to do at the bar")
    init.add_argument("--runs", type=int, default=1, help="runs per score, median wins, plus one warm-up run")
    init.add_argument("--min-gain", default="0", help="smallest change that counts, a number or a percent like 2%%")
    init.add_argument("--timeout", type=int, default=1800, help="seconds per check run")
    init.add_argument("--holdout", help="check on cases the climber never sees")
    init.add_argument("--holdout-once", action="store_true",
                      help="skip automatic holdout runs on init/try and allow one post-selection holdout read")
    init.add_argument("--holdout-every", type=int,
                      help="auto-run blind holdout checkpoint every N kept steps to catch overfitting mid-climb")
    init.add_argument("--holdout-vault",
                      help="external 0700 directory for process-isolated holdout signing key & query budget state")
    init.add_argument("--holdout-budget", type=int,
                      help="maximum blind holdout queries allowed across the climb (enforced cryptographically in vault)")
    init.add_argument("--stat-test", choices=["bootstrap", "permutation", "mcnemar", "wilcoxon"],
                      help="require paired case-level statistical significance before keeping a gain")
    init.add_argument("--alpha", type=float, default=0.05,
                      help="significance threshold for --stat-test (default: 0.05)")
    init.add_argument("--race-early-stop", action="store_true",
                      help="F-Race early stopping: halt remaining repeats when a candidate is clearly losing")
    init.add_argument("--auto-min-gain", action="store_true",
                      help="auto-calibrate --min-gain floor from baseline repeat noise (2 * noise_std)")
    init.add_argument("--thresholdout", action="store_true",
                      help="enable Dwork et al. Thresholdout reusable holdout release")
    init.add_argument("--thresholdout-tol", type=float, default=0.02,
                      help="Thresholdout dev-vs-holdout agreement tolerance (default: 0.02)")
    init.add_argument("--thresholdout-noise", type=float, default=0.01,
                      help="Thresholdout Laplace noise scale sigma (default: 0.01)")
    init.add_argument("--prefer-simpler", action="store_true",
                      help="keep score-tying refactors that strictly reduce production LOC or regex count")
    init.add_argument("--lock", action="append", help="file or folder the climber may not edit")
    init.add_argument("--max-steps", type=int, help="soft limit: past it, steps go on while they still gain")
    init.add_argument("--max-hours", type=float, help="soft limit in hours since init, like --max-steps")
    init.add_argument("--hard", action="store_true", help="stop exactly at --max-steps and --max-hours")
    init.add_argument("--paired", action="store_true",
                      help="score each step against the best commit in alternating runs, for checks the machine's load moves")
    init.add_argument("--here", action="store_true", help="climb on the current branch")

    attempt = sub.add_parser("try", help="score the current edit, keep it or undo it")
    attempt.add_argument("idea")
    attempt.add_argument("--fix", action="store_true", help="keep a fix that holds the score, for a break the guards missed")
    attempt.add_argument("--accept-drop", action="store_true", help="with --fix, allow a human-approved anti-exploit/correctness fix to lower best score honestly")
    attempt.add_argument("--name")
    attempt.add_argument("--guards-first", action="store_true", help="run guards before check so broken edits fail fast (automatic when avg check >= 60s)")
    attempt.add_argument("--no-guards-first", action="store_true", help="always run check before guards even on slow checks")
    attempt.add_argument("--probe", help="fast (<15s) pre-check command proving the edit triggers on missed case(s) before running full check")
    attempt.add_argument("--no-probe", action="store_true", help="skip the card-level --probe command for this try")
    attempt.add_argument("--no-cache", action="store_true", help="bypass the content-addressed SQLite eval cache for this try")
    attempt.add_argument("--force-override", action="store_true", help="bypass hard circuit breakers (architecture-mode, holdout-peak collapse, cassette blindness)")
    attempt.add_argument("--allow-large-diff", action="store_true", help="allow >350 changed lines during a stall")

    status = sub.add_parser("status", help="where the climb stands")
    status.add_argument("name", nargs="?")
    status.add_argument("--last", type=int, default=10)

    holdout = sub.add_parser("holdout", help="run the holdout check now")
    holdout.add_argument("name", nargs="?")
    holdout.add_argument("--why", default="milestone")
    holdout.add_argument("--reuse-verified", action="store_true", help="reuse an already-verified HMAC vault receipt for current HEAD+fingerprint instead of burning another query")

    bump = sub.add_parser("raise", help="set a harder bar after reaching this one")
    bump.add_argument("target", help="a number or a factor like 2x over the current best")
    bump.add_argument("--why", required=True)
    bump.add_argument("--name")

    relock = sub.add_parser("relock", help="accept a fixed check and measure again")
    relock.add_argument("name", nargs="?", default=argparse.SUPPRESS)
    relock.add_argument("--why", required=True)
    relock.add_argument("--name")

    budget = sub.add_parser("budget", help="adjust hours/steps, fast --probe, --holdout-every, --holdout-target, or race hydration defaults mid-climb")
    budget.add_argument("--hours", type=float, help="hours from now")
    budget.add_argument("--steps", type=int, help="steps from now")
    budget.add_argument("--probe", help="set or update fast (<15s) pre-check probe command (pass '' to clear)")
    budget.add_argument("--probe-target", help="set or update required --probe score floor/ceiling (pass '' or 'none' to clear)")
    budget.add_argument("--holdout-every", type=int, help="set automatic blind holdout cadence in kept steps (0 to disable)")
    budget.add_argument("--holdout-target", help="set or update required blind holdout bar (pass '' or 'none' to clear)")
    budget.add_argument("--holdout-budget", type=int, help="increase or set maximum blind holdout vault queries")
    budget.add_argument("--race-clone", action="append", help="default gitignored dir/file to CoW-clone into parallel race lanes (repeatable; pass '' to clear)")
    budget.add_argument("--race-link", action="append", help="default gitignored dir/file to symlink into parallel race lanes (repeatable; pass '' to clear)")
    budget.add_argument("--race-exclude", action="append", help="default glob to prune inside cloned race dirs, e.g. '*holdout*' (repeatable; pass '' to clear)")
    budget.add_argument("--serial-splits", action="store_true", help="run --check (dev) and --val sequentially (enables fail-fast --val skip under --select-on min)")
    budget.add_argument("--parallel-splits", action="store_true", help="run --check (dev) and --val concurrently (default)")
    budget.add_argument("name", nargs="?", default=argparse.SUPPRESS)
    budget.add_argument("--off", action="store_true", help="remove both limits")
    budget.add_argument("--name")

    review = sub.add_parser("review", help="log a blocker review and what it found")
    review.add_argument("found")
    review.add_argument("--name")
    review.add_argument("--skeptic", help="concrete raw-evidence summary from an independent fresh-context skeptic audit")
    review.add_argument("--force", action="store_true", help="allow logging a review before PLATEAU steps (only when human-directed)")

    drop = sub.add_parser("drop", help="abandon a climb, go back to the base branch, keep the old branch")
    drop.add_argument("name", nargs="?")

    listing = sub.add_parser("list", help="show every climb in this repo")

    keep = sub.add_parser("save", help="save the check, guards, and notes as a reusable kit")
    keep.add_argument("name", nargs="?")

    kits = sub.add_parser("kits", help="list saved kits from every repo, this repo first")
    kits.add_argument("words", nargs="?", default="", help="only kits whose name, goal, or check has these words")

    reuse = sub.add_parser("reuse", help="restore a kit's files and print its init command")
    reuse.add_argument("kit", help="name, or repo/name")

    noise = sub.add_parser("check-noise", help="measure empirical score spread and sub-metric jitter on clean HEAD")
    noise.add_argument("name", nargs="?")
    noise.add_argument("--runs", type=int, default=3, help="number of identical clean-HEAD runs (default 3)")

    audit = sub.add_parser("audit", help="pre-ship integrity audit: case-ID leak scan, relock ledger, holdout transfer, heuristic bloat, and hygiene")
    audit.add_argument("name", nargs="?")
    audit.add_argument("--json", action="store_true", help="print structured JSON audit report")
    audit.add_argument("--strict", action="store_true", help="exit non-zero on case-ID leaks, overfit, low transfer, or narrow-heuristic bloat")
    audit.add_argument("--min-transfer", type=float, default=LOW_TRANSFER_RATIO, help="minimum blind holdout transfer ratio before LOW TRANSFER WARNING fires (default 0.30)")
    audit.add_argument("--allow-low-transfer", action="store_true", help="allow --strict to pass low-transfer/bloat warnings (only after explicit human approval)")

    race = sub.add_parser("race", help="parallel candidate fan-out: spin up isolated worktree lanes, score in parallel, promote winner via canonical try")
    race_sub = race.add_subparsers(dest="race_action", required=True)

    r_start = race_sub.add_parser("start", help="create 1-4 isolated git worktree lanes hydrated from current HEAD")
    r_start.add_argument("lanes", nargs="+", help="lane names (e.g. lane-a lane-b lane-c)")
    r_start.add_argument("--name", help="climb name")
    r_start.add_argument("--from", dest="from_ref", help="git ref to branch lanes from (default HEAD)")
    r_start.add_argument("--clone", action="append", help="gitignored dir/file to APFS/reflink CoW-clone into each lane (e.g. .data)")
    r_start.add_argument("--link", action="append", help="gitignored read-only dir/file to symlink into each lane (e.g. .venv)")
    r_start.add_argument("--exclude", action="append", help="glob to remove from cloned state dirs in lanes (e.g. '*holdout*')")
    r_start.add_argument("--seed-patch", help="optional patch file applied to every lane after creation (kept uncommitted on top of HEAD)")
    r_start.add_argument("--idea", action="append", help="optional lane idea annotation as 'lane:description' (repeatable)")
    r_start.add_argument("--replace", action="store_true", help="recreate an existing lane worktree")
    r_start.add_argument("--force", action="store_true", help=f"allow more than {MAX_RACE_LANES} active lanes")

    r_check = race_sub.add_parser("check", help="score a lane concurrently (per-lane lock only; never mutates main branch)")
    r_check.add_argument("lane", help="lane name")
    r_check.add_argument("idea", help="hypothesis description for this lane")
    r_check.add_argument("--name", help="climb name")
    r_check.add_argument("--guards-first", action="store_true", help="run guards before check")
    r_check.add_argument("--no-guards-first", action="store_true", help="run check before guards")
    r_check.add_argument("--probe", help="override fast pre-check probe command for this lane")
    r_check.add_argument("--no-probe", action="store_true", help="skip card-level probe for this lane")

    r_status = race_sub.add_parser("status", help="show parallel race leaderboard sorted by score")
    r_status.add_argument("name", nargs="?", default=argparse.SUPPRESS)
    r_status.add_argument("--name", help="climb name")
    r_status.add_argument("--json", action="store_true", help="print structured JSON leaderboard")

    r_promote = race_sub.add_parser("promote", help="apply winning lane patch onto main climb branch and run canonical `climb.py try`")
    r_promote.add_argument("lane", help="winning lane name to promote")
    r_promote.add_argument("--name", help="climb name")
    r_promote.add_argument("--idea", help="override step idea text")
    r_promote.add_argument("--fix", action="store_true", help="forward --fix to canonical `climb.py try`")
    r_promote.add_argument("--accept-drop", action="store_true", help="with --fix, forward --accept-drop for human-authorized experiments/anti-exploit fixes")
    r_promote.add_argument("--guards-first", action="store_true", help="forward --guards-first")
    r_promote.add_argument("--no-guards-first", action="store_true", help="forward --no-guards-first")
    r_promote.add_argument("--probe", help="forward --probe")
    r_promote.add_argument("--no-probe", action="store_true", help="forward --no-probe")
    r_promote.add_argument("--keep-lane", action="store_true", help="keep the promoted lane's worktree on disk")

    r_clean = race_sub.add_parser("clean", help="remove race lane worktrees and metadata")
    r_clean.add_argument("lanes", nargs="*", help="specific lane names to remove (default: all non-running)")
    r_clean.add_argument("--name", help="climb name")
    r_clean.add_argument("--all", action="store_true", help="clean all lanes")
    r_clean.add_argument("--worktrees-only", action="store_true", help="remove worktrees but retain lanes/<lane>/ metadata and patches")
    r_clean.add_argument("--force", action="store_true", help="also clean lanes marked running")

    r_graft = race_sub.add_parser("graft", help="crossover-merge two complementary race lanes in an isolated worktree and score the union")
    r_graft.add_argument("lane_a", help="first race lane name")
    r_graft.add_argument("lane_b", help="second race lane name")
    r_graft.add_argument("--name", help="climb name")
    r_graft.add_argument("--json", action="store_true", help="print structured JSON graft summary")

    r_run = race_sub.add_parser("run", help="score all (or named) race lanes concurrently in parallel with optional ASHA & auto-graft")
    r_run.add_argument("lanes", nargs="*", help="optional lane names (defaults to all active lanes)")
    r_run.add_argument("--all", action="store_true", help="run all active lanes")
    r_run.add_argument("--name", help="climb name")
    r_run.add_argument("--idea", help="default hypothesis label for lanes without an annotated idea")
    r_run.add_argument("--parallel", type=int, default=MAX_RACE_LANES, help=f"max concurrent lanes (default {MAX_RACE_LANES})")
    r_run.add_argument("--asha", action="store_true", help="enable cross-lane successive halving early pruning")
    r_run.add_argument("--auto-graft", action="store_true", help="automatically graft top complementary pair if found")
    r_run.add_argument("--json", action="store_true", help="print structured JSON summary")

    arch = sub.add_parser("archive", help="inspect or checkout stepping stones from the MAP-Elites behavioral archive")
    arch_sub = arch.add_subparsers(dest="archive_action", required=True)
    arch_list = arch_sub.add_parser("list", help="list archived niche elites")
    arch_list.add_argument("--name", help="climb name")
    arch_list.add_argument("--json", action="store_true", help="print JSON archive")
    arch_co = arch_sub.add_parser("checkout", help="restore an archived stepping-stone cell into the working tree")
    arch_co.add_argument("cell", help="archive cell key to checkout")
    arch_co.add_argument("--name", help="climb name")

    pareto = sub.add_parser("pareto", help="inspect or select operating points on the multi-objective Pareto frontier")
    pareto_sub = pareto.add_subparsers(dest="pareto_action", required=True)
    p_list = pareto_sub.add_parser("list", help="list non-dominated Pareto frontier points and hypervolume")
    p_list.add_argument("--name", help="climb name")
    p_list.add_argument("--json", action="store_true", help="print JSON frontier")
    p_sel = pareto_sub.add_parser("select", help="restore a frontier operating point by step number or commit prefix")
    p_sel.add_argument("point", help="frontier step number or commit SHA prefix")
    p_sel.add_argument("--name", help="climb name")

    adv = sub.add_parser("preflight-adversarial", help="red-team a check command with deterministic exploit payloads before locking it")
    adv.add_argument("--name", help="climb name to load --check, --baseline, and --direction from card.json")
    adv.add_argument("--check", help="check command to test (supports stdin, --results, --candidate, or {results_file})")
    adv.add_argument("--baseline", type=float, help="baseline score that no exploit payload may meet or beat")
    adv.add_argument("--direction", choices=["max", "min"], default=None)
    adv.add_argument("--timeout", type=int, default=30)
    adv.add_argument("--json", action="store_true", help="print structured JSON report")

    inv = sub.add_parser("check-invariance", help="test candidate accuracy under semantic-preserving metamorphic perturbations")
    inv.add_argument("--cases", required=True, help="JSON file of benchmark cases [{id, text, options?, expected}]")
    inv.add_argument("--cmd", required=True, help="candidate command receiving one case JSON on stdin and printing predicted label")
    inv.add_argument("--max-drop", type=float, default=0.1, help="maximum allowed accuracy drop under perturbation (default: 0.1)")
    inv.add_argument("--timeout", type=int, default=30)
    inv.add_argument("--json", action="store_true", help="print structured JSON report")

    tel = sub.add_parser("telemetry", help="inspect structured per-case telemetry, flaky quarantine, failure clusters, and complementary lanes")
    tel.add_argument("name", nargs="?")
    tel.add_argument("--json", action="store_true", help="print structured JSON telemetry summary")

    att = sub.add_parser("attest", help="emit an HMAC-SHA256 signed PR attestation (hc-attest/1) for CI verification")
    att.add_argument("name", nargs="?")
    att.add_argument("--out", help="destination path for signed attestation JSON (default: .hill-climb/<name>/attestation.json)")
    att.add_argument("--key-env", default="HILLCLIMB_ATTEST_KEY", help="environment variable holding HMAC signing key")
    att.add_argument("--allow-low-transfer", action="store_true", help="human-approved override matching audit --allow-low-transfer")
    att.add_argument("--json", action="store_true", help="print signed attestation JSON to stdout")

    disc = sub.add_parser("discover", help="auto-detect repo languages, tests, guards, datasets, and ready-to-run climb blueprints")
    disc.add_argument("--dir", help="repository directory (default: current repo)")
    disc.add_argument("--json", action="store_true", help="print structured JSON discovery report")

    frg = sub.add_parser("forge", help="scaffold a hardened, group-stratified 3-split (dev/val/0700 vault holdout) verifier harness")
    frg.add_argument("name", help="climb name (lowercase letters, digits, dashes)")
    frg.add_argument("--kind", default="auto", choices=["auto", "code", "perf", "agent", "prompt", "rag", "api", "ui"])
    frg.add_argument("--goal", help="plain-English optimization goal")
    frg.add_argument("--dataset", help="optional JSON, JSONL, or CSV dataset to split without group leakage")
    frg.add_argument("--group-key", help="field to group-stratify splits by (auto-detected if omitted)")
    frg.add_argument("--candidate", help="optional candidate runner command")
    frg.add_argument("--vault", help="optional external 0700 vault directory for sealed holdout")
    frg.add_argument("--dir", help="repository directory (default: current repo)")
    frg.add_argument("--apply", action="store_true", help="write forged scorer, dev/val splits, and vaulted holdout to disk")
    frg.add_argument("--json", action="store_true", help="print structured JSON forge plan")

    nxt = sub.add_parser("next", help="compact <1.2KB tactical compass: phase, top failure clusters, worst slice, dead ends, and exact next command")
    nxt.add_argument("name", nargs="?", default=argparse.SUPPRESS)
    nxt.add_argument("--name", help="climb name")
    nxt.add_argument("--json", action="store_true", help="print structured JSON compass")

    abl = sub.add_parser("ablate", help="counterfactually revert each changed file in an isolated worktree to prune zero-gain / dev-only bloat")
    abl.add_argument("name", nargs="?", default=argparse.SUPPRESS)
    abl.add_argument("--name", help="climb name")
    abl.add_argument("--apply", action="store_true", help="revert detected prunable bloat files in the working tree")
    abl.add_argument("--json", action="store_true", help="print structured JSON ablation report")

    st = sub.add_parser("stress-test", help="run zero-holdout metamorphic + boundary generalization stress suite on a candidate")
    st.add_argument("--cases", required=True, help="JSON/JSONL file of benchmark cases")
    st.add_argument("--cmd", required=True, help="candidate command receiving one case JSON on stdin")
    st.add_argument("--max-drop", type=float, default=0.1, help="maximum allowed accuracy drop under perturbation (default: 0.1)")
    st.add_argument("--timeout", type=int, default=30)
    st.add_argument("--json", action="store_true", help="print structured JSON report")

    cac = sub.add_parser("cache", help="inspect or clear the content-addressed SQLite eval cache")
    cac.add_argument("cache_action", nargs="?", default="status", choices=["status", "clear"])
    cac.add_argument("--name", help="climb name")
    cac.add_argument("--json", action="store_true", help="print structured JSON cache stats")

    cas = sub.add_parser("cassette", help="inspect or clear the read-through I/O cassette (HILLCLIMB_CASSETTE_DB)")
    cas.add_argument("cassette_action", nargs="?", default="status", choices=["status", "clear"])
    cas.add_argument("name", nargs="?", default=argparse.SUPPRESS)
    cas.add_argument("--name", help="climb name")
    cas.add_argument("--namespace", help="optional namespace to clear")
    cas.add_argument("--json", action="store_true", help="print structured JSON cassette stats")

    diag = sub.add_parser("diagnose", help="Pareto failure autopsy of remaining misses + 3 orthogonal race lane briefs")
    diag.add_argument("name", nargs="?", default=argparse.SUPPRESS)
    diag.add_argument("--name", help="climb name")
    diag.add_argument("--json", action="store_true", help="print structured JSON diagnosis")
    return parser.parse_args(argv)


def _on_signal(signum, _frame):
    raise Interrupted(signum)


_ORIG_CWD = Path.cwd()


def main(argv=None):
    global _ORIG_CWD
    _ORIG_CWD = Path.cwd()
    args = parse(argv)
    held = None
    prev_handlers = {}
    is_main = threading.current_thread() is threading.main_thread()
    try:
        if is_main:
            for sig in (signal.SIGINT, signal.SIGTERM):
                prev_handlers[sig] = signal.getsignal(sig)
                signal.signal(sig, _on_signal)
        try:
            standalone = args.command in ("preflight-adversarial", "check-invariance", "stress-test", "discover")
            if not standalone:
                os.chdir(repo())
                home = Path(".hill-climb/home")
                if args.command != "init" and home.is_file() and not list(climbs_dir().glob("*/card.json")):
                    os.chdir(home.read_text().strip())
            needs_global_lock = args.command not in ("status", "list", "kits", "audit", "telemetry", "attest", "preflight-adversarial", "check-invariance", "stress-test", "discover", "next", "cache", "cassette", "diagnose") and not (
                args.command == "race" and getattr(args, "race_action", None) in ("check", "run", "status", "graft")
            ) and not (
                args.command == "ablate" and not getattr(args, "apply", False)
            ) and not (
                args.command == "forge" and not getattr(args, "apply", False)
            ) and not (
                args.command == "archive" and getattr(args, "archive_action", None) == "list"
            ) and not (
                args.command == "pareto" and getattr(args, "pareto_action", None) == "list"
            )
            held = hold_lock() if needs_global_lock else None
        except Fail as error:
            print(error, file=sys.stderr)
            return 1
        handlers = {
            "init": cmd_init, "try": cmd_try, "status": cmd_status, "holdout": cmd_holdout,
            "raise": cmd_raise, "relock": cmd_relock, "review": cmd_review, "budget": cmd_budget, "drop": cmd_drop, "list": cmd_list,
            "save": cmd_save, "kits": cmd_kits, "reuse": cmd_reuse, "check-noise": cmd_check_noise, "audit": cmd_audit, "race": cmd_race,
            "archive": cmd_archive, "pareto": cmd_pareto, "telemetry": cmd_telemetry, "attest": cmd_attest,
            "preflight-adversarial": cmd_preflight_adversarial, "check-invariance": cmd_check_invariance,
            "discover": cmd_discover, "forge": cmd_forge, "next": cmd_next, "ablate": cmd_ablate,
            "stress-test": cmd_stress_test, "cache": cmd_cache, "cassette": cmd_cassette, "diagnose": cmd_diagnose,
        }
        try:
            handlers[args.command](args)
        except (Fail, ValueError) as error:
            print(error, file=sys.stderr)
            return 1
        return 0
    except Interrupted as error:
        kill_active_pgs()
        print(f"Interrupted (signal {error.signum}).", file=sys.stderr)
        return 128 + error.signum
    except KeyboardInterrupt:
        kill_active_pgs()
        print("Interrupted.", file=sys.stderr)
        return 130
    finally:
        if is_main:
            for sig, prev in prev_handlers.items():
                signal.signal(sig, prev)
        if held is not None:
            held.close()


if __name__ == "__main__":
    sys.exit(main())
