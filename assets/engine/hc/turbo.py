"""100x Speed Engine: Content-addressed SQLite eval cache, parallel fail-fast guards/checks, and fail-first priority injection."""
from __future__ import annotations

import concurrent.futures
import hashlib
import json
import os
import sqlite3
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Callable

_CACHE_FILE = "eval-cache.sqlite"
_MAX_CACHE_ROWS = 5000


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_str(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()


def compute_working_tree_fingerprint(
    roots: list[Path],
    *,
    scope_paths: list[str] | None = None,
    root_labels: list[str] | None = None,
) -> str:
    """Fast (<8ms) content-addressed fingerprint of tracked+untracked workspace state without mutating .git/index."""
    hasher = hashlib.sha256()
    norm_scopes = [p.strip().replace("\\", "/").lstrip("./").rstrip("/") for p in (scope_paths or []) if p.strip()]
    paired = [
        (Path(r).resolve(), str(Path(lbl).resolve()) if lbl else str(Path(r).resolve()))
        for r, lbl in zip(roots, root_labels or [None] * len(roots))
    ]
    for root, label in sorted(paired, key=lambda item: item[1]):
        hasher.update(label.encode("utf-8"))
        hasher.update(b"\0")
        head_tree = subprocess.run(
            ["git", "rev-parse", "HEAD^{tree}"],
            cwd=str(root), capture_output=True, text=True,
        )
        hasher.update((head_tree.stdout.strip() if head_tree.returncode == 0 else "NO_HEAD").encode("utf-8"))
        hasher.update(b"\0")
        # Porcelain status covers staged, unstaged, and untracked non-ignored files in one syscall pass.
        st_cmd = ["git", "status", "--porcelain=v1", "-z", "--untracked-files=normal"]
        if norm_scopes:
            st_cmd.extend(["--", *norm_scopes])
        st = subprocess.run(st_cmd, cwd=str(root), capture_output=True)
        if st.returncode != 0:
            # Fallback to timestamp entropy so we never serve a false cache hit on non-git dirs.
            hasher.update(f"UNHASHABLE:{time.time_ns()}".encode("utf-8"))
            continue
        raw = st.stdout
        entries = raw.split(b"\0")
        i = 0
        dirty_paths: list[tuple[str, str]] = []
        while i < len(entries):
            item = entries[i]
            i += 1
            if not item or len(item) < 4:
                continue
            status_code = item[:2].decode("ascii", errors="replace")
            rel = item[3:].decode("utf-8", errors="replace")
            if status_code[0] in ("R", "C") and i < len(entries):
                # Consume the second path of a rename/copy record.
                i += 1
            if rel.startswith(".hill-climb/") or rel == ".hill-climb":
                continue
            dirty_paths.append((status_code, rel))
        dirty_paths.sort(key=lambda item: item[1])
        for status_code, rel in dirty_paths:
            # Normalize staged vs unstaged flags since checks execute against working-tree bytes on disk.
            norm_state = "D" if "D" in status_code else "M"
            hasher.update(norm_state.encode("ascii"))
            hasher.update(b":")
            hasher.update(rel.encode("utf-8"))
            hasher.update(b":")
            full = root / rel
            if full.is_symlink():
                try:
                    hasher.update(b"L:" + os.readlink(full).encode("utf-8"))
                except OSError:
                    hasher.update(b"L:ERR")
            elif full.is_file():
                try:
                    h = hashlib.sha256()
                    with full.open("rb") as fh:
                        while True:
                            chunk = fh.read(65536)
                            if not chunk:
                                break
                            h.update(chunk)
                    hasher.update(b"F:" + h.hexdigest().encode("ascii"))
                except OSError:
                    hasher.update(b"F:ERR")
            elif full.is_dir():
                hasher.update(b"D")
            else:
                hasher.update(b"DELETED")
            hasher.update(b"\0")
    return hasher.hexdigest()


class EvalCache:
    """Content-addressed SQLite WAL cache for deterministic checks, guards, and val evaluations."""

    def __init__(self, folder: Path, *, enabled: bool = True) -> None:
        self.folder = Path(folder)
        self.path = self.folder / _CACHE_FILE
        self.enabled = enabled
        self._lock = threading.Lock()
        if self.enabled:
            self._init_db()

    def _connect(self) -> sqlite3.Connection:
        self.folder.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.path), timeout=5.0)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        return conn

    def _init_db(self) -> None:
        try:
            with self._lock, self._connect() as conn:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS eval_cache (
                        cache_key TEXT PRIMARY KEY,
                        kind TEXT NOT NULL,
                        command TEXT NOT NULL,
                        tree_fp TEXT NOT NULL,
                        payload_json TEXT NOT NULL,
                        saved_seconds REAL NOT NULL DEFAULT 0.0,
                        hit_count INTEGER NOT NULL DEFAULT 0,
                        created_at REAL NOT NULL,
                        last_hit_at REAL NOT NULL
                    )
                    """
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS cache_stats (
                        id INTEGER PRIMARY KEY CHECK (id = 1),
                        hits INTEGER NOT NULL DEFAULT 0,
                        misses INTEGER NOT NULL DEFAULT 0,
                        seconds_saved REAL NOT NULL DEFAULT 0.0
                    )
                    """
                )
                conn.execute(
                    "INSERT OR IGNORE INTO cache_stats (id, hits, misses, seconds_saved) VALUES (1, 0, 0, 0.0)"
                )
        except sqlite3.Error:
            self.enabled = False

    @staticmethod
    def make_key(
        *,
        kind: str,
        command: str | list[str],
        tree_fp: str,
        lock_fp: str = "",
        extra: str = "",
    ) -> str:
        cmd_str = json.dumps(command) if isinstance(command, list) else str(command)
        raw = f"{kind}\0{cmd_str}\0{tree_fp}\0{lock_fp}\0{extra}"
        return _sha256_str(raw)

    def get(self, cache_key: str) -> dict[str, Any] | None:
        if not self.enabled or not self.path.is_file():
            return None
        try:
            now = time.time()
            with self._lock, self._connect() as conn:
                row = conn.execute(
                    "SELECT payload_json, saved_seconds FROM eval_cache WHERE cache_key = ?",
                    (cache_key,),
                ).fetchone()
                if not row:
                    conn.execute("UPDATE cache_stats SET misses = misses + 1 WHERE id = 1")
                    return None
                payload = json.loads(row[0])
                dur = float(row[1] or 0.0)
                conn.execute(
                    "UPDATE eval_cache SET hit_count = hit_count + 1, last_hit_at = ? WHERE cache_key = ?",
                    (now, cache_key),
                )
                conn.execute(
                    "UPDATE cache_stats SET hits = hits + 1, seconds_saved = seconds_saved + ? WHERE id = 1",
                    (dur,),
                )
                return payload
        except (sqlite3.Error, ValueError):
            return None

    def put(
        self,
        *,
        cache_key: str,
        kind: str,
        command: str | list[str],
        tree_fp: str,
        payload: dict[str, Any],
        duration_seconds: float,
    ) -> None:
        if not self.enabled:
            return
        cmd_str = json.dumps(command) if isinstance(command, list) else str(command)
        now = time.time()
        try:
            with self._lock, self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO eval_cache (cache_key, kind, command, tree_fp, payload_json, saved_seconds, hit_count, created_at, last_hit_at)
                    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
                    ON CONFLICT(cache_key) DO UPDATE SET
                        payload_json = excluded.payload_json,
                        saved_seconds = excluded.saved_seconds,
                        last_hit_at = excluded.last_hit_at
                    """,
                    (cache_key, kind, cmd_str, tree_fp, json.dumps(payload), max(0.0, float(duration_seconds)), now, now),
                )
                count_row = conn.execute("SELECT COUNT(*) FROM eval_cache").fetchone()
                if count_row and int(count_row[0]) > _MAX_CACHE_ROWS:
                    conn.execute(
                        "DELETE FROM eval_cache WHERE cache_key IN ("
                        "SELECT cache_key FROM eval_cache ORDER BY last_hit_at ASC LIMIT ?"
                        ")",
                        (int(count_row[0]) - _MAX_CACHE_ROWS,),
                    )
        except sqlite3.Error:
            pass

    def stats(self) -> dict[str, Any]:
        if not self.path.is_file():
            return {"enabled": self.enabled, "entries": 0, "hits": 0, "misses": 0, "hit_rate": 0.0, "seconds_saved": 0.0}
        try:
            with self._lock, self._connect() as conn:
                entries = int((conn.execute("SELECT COUNT(*) FROM eval_cache").fetchone() or [0])[0])
                srow = conn.execute("SELECT hits, misses, seconds_saved FROM cache_stats WHERE id = 1").fetchone()
                hits = int(srow[0]) if srow else 0
                misses = int(srow[1]) if srow else 0
                saved = round(float(srow[2]), 3) if srow else 0.0
                total = hits + misses
                return {
                    "enabled": self.enabled,
                    "entries": entries,
                    "hits": hits,
                    "misses": misses,
                    "hit_rate": round(hits / total, 4) if total > 0 else 0.0,
                    "seconds_saved": saved,
                }
        except sqlite3.Error:
            return {"enabled": self.enabled, "entries": 0, "hits": 0, "misses": 0, "hit_rate": 0.0, "seconds_saved": 0.0}

    def clear(self) -> int:
        if not self.path.is_file():
            return 0
        try:
            with self._lock, self._connect() as conn:
                count = int((conn.execute("SELECT COUNT(*) FROM eval_cache").fetchone() or [0])[0])
                conn.execute("DELETE FROM eval_cache")
                conn.execute("UPDATE cache_stats SET hits = 0, misses = 0, seconds_saved = 0.0 WHERE id = 1")
                return count
        except sqlite3.Error:
            return 0


def run_guards_parallel_fail_fast(
    guards: list[str],
    *,
    timeout: int,
    cwd: Path | str,
    env: dict[str, str] | None = None,
    cache: EvalCache | None = None,
    tree_fp: str | None = None,
    lock_fp: str = "",
) -> dict[str, Any]:
    """Run all guard commands concurrently, terminating sibling processes immediately when any guard fails."""
    if not guards:
        return {"ok": True, "failed_guard": None, "output": "", "seconds": 0.0, "cached": 0, "ran": 0}

    t0 = time.monotonic()
    pending: list[tuple[int, str, str | None]] = []
    cached_hits = 0
    for idx, cmd in enumerate(guards):
        ckey = None
        if cache and cache.enabled and tree_fp:
            ckey = EvalCache.make_key(kind="guard", command=cmd, tree_fp=tree_fp, lock_fp=lock_fp)
            hit = cache.get(ckey)
            if hit is not None:
                cached_hits += 1
                if not hit.get("ok", False):
                    return {
                        "ok": False,
                        "failed_guard": cmd,
                        "output": str(hit.get("output") or ""),
                        "seconds": round(time.monotonic() - t0, 4),
                        "cached": cached_hits,
                        "ran": 0,
                        "from_cache": True,
                    }
                continue
        pending.append((idx, cmd, ckey))

    if not pending:
        return {
            "ok": True,
            "failed_guard": None,
            "output": "",
            "seconds": round(time.monotonic() - t0, 4),
            "cached": cached_hits,
            "ran": 0,
            "from_cache": True,
        }

    # Single guard fast path avoids thread overhead.
    run_env = {**os.environ, **(env or {})}
    if len(pending) == 1:
        _, cmd, ckey = pending[0]
        gt0 = time.monotonic()
        try:
            proc = subprocess.run(
                cmd, shell=True, cwd=str(cwd), env=run_env,
                capture_output=True, text=True, timeout=timeout,
            )
            gdur = time.monotonic() - gt0
            out = (proc.stdout or "") + (proc.stderr or "")
            ok = proc.returncode == 0
            if cache and ckey and tree_fp:
                cache.put(cache_key=ckey, kind="guard", command=cmd, tree_fp=tree_fp, payload={"ok": ok, "output": out[:4000]}, duration_seconds=gdur)
            return {
                "ok": ok,
                "failed_guard": None if ok else cmd,
                "output": "" if ok else out,
                "seconds": round(time.monotonic() - t0, 4),
                "cached": cached_hits,
                "ran": 1,
                "from_cache": False,
            }
        except subprocess.TimeoutExpired:
            return {
                "ok": False,
                "failed_guard": cmd,
                "output": f"guard timed out after {timeout}s",
                "seconds": round(time.monotonic() - t0, 4),
                "cached": cached_hits,
                "ran": 1,
                "from_cache": False,
            }

    cancel = threading.Event()
    procs_lock = threading.Lock()
    active_procs: list[subprocess.Popen[str]] = []

    def _kill_all() -> None:
        with procs_lock:
            for p in list(active_procs):
                try:
                    if p.poll() is None:
                        p.terminate()
                        try:
                            p.wait(timeout=0.3)
                        except subprocess.TimeoutExpired:
                            p.kill()
                except OSError:
                    pass

    def _run_one(item: tuple[int, str, str | None]) -> dict[str, Any]:
        _, cmd, ckey = item
        if cancel.is_set():
            return {"ok": True, "cancelled": True, "cmd": cmd, "output": "", "dur": 0.0, "ckey": ckey}
        gt0 = time.monotonic()
        proc = subprocess.Popen(
            cmd, shell=True, cwd=str(cwd), env=run_env,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        with procs_lock:
            active_procs.append(proc)
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
            gdur = time.monotonic() - gt0
            out = (stdout or "") + (stderr or "")
            ok = proc.returncode == 0
            return {"ok": ok, "cancelled": False, "cmd": cmd, "output": out, "dur": gdur, "ckey": ckey}
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
            return {"ok": False, "cancelled": False, "cmd": cmd, "output": f"guard timed out after {timeout}s", "dur": float(timeout), "ckey": ckey}
        finally:
            with procs_lock:
                if proc in active_procs:
                    active_procs.remove(proc)

    max_workers = min(len(pending), 4)
    failure: dict[str, Any] | None = None
    ran = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
        futs = [pool.submit(_run_one, item) for item in pending]
        for fut in concurrent.futures.as_completed(futs):
            res = fut.result()
            if res.get("cancelled"):
                continue
            ran += 1
            if not res["ok"]:
                if failure is None:
                    failure = res
                    cancel.set()
                    _kill_all()
            elif cache and res["ckey"] and tree_fp:
                cache.put(
                    cache_key=res["ckey"], kind="guard", command=res["cmd"], tree_fp=tree_fp,
                    payload={"ok": True, "output": res["output"][:4000]}, duration_seconds=res["dur"],
                )
    if failure is not None:
        if cache and failure["ckey"] and tree_fp and "timed out" not in failure["output"]:
            cache.put(
                cache_key=failure["ckey"], kind="guard", command=failure["cmd"], tree_fp=tree_fp,
                payload={"ok": False, "output": failure["output"][:4000]}, duration_seconds=failure["dur"],
            )
        return {
            "ok": False,
            "failed_guard": failure["cmd"],
            "output": failure["output"],
            "seconds": round(time.monotonic() - t0, 4),
            "cached": cached_hits,
            "ran": ran,
            "from_cache": False,
        }
    return {
        "ok": True,
        "failed_guard": None,
        "output": "",
        "seconds": round(time.monotonic() - t0, 4),
        "cached": cached_hits,
        "ran": ran,
        "from_cache": False,
    }


def extract_priority_case_env(folder: Path, direction: str = "max") -> dict[str, str]:
    """Build fail-first priority env vars from best.txt and cases.jsonl so checks surface failures in milliseconds."""
    from hc import telemetry as hc_tel

    failed: list[str] = []
    seen: set[str] = set()
    rows = hc_tel.load_case_rows(folder / "cases.jsonl")
    if rows:
        latest_step = max(int(r.get("step", 0)) for r in rows)
        for r in rows:
            if int(r.get("step", 0)) == latest_step and not bool(r.get("passed")):
                cid = str(r.get("case_id") or "").strip()
                if cid and cid not in seen:
                    seen.add(cid)
                    failed.append(cid)
    if not failed:
        best_path = folder / "best.txt"
        if best_path.is_file():
            recs = hc_tel.parse_case_records(best_path.read_text(encoding="utf-8", errors="replace"), direction=direction)
            for rec in recs:
                if not rec.get("passed"):
                    cid = str(rec.get("case_id") or "").strip()
                    if cid and cid not in seen:
                        seen.add(cid)
                        failed.append(cid)
    if not failed:
        return {}
    joined = ",".join(failed[:64])
    return {
        "HILLCLIMB_FAILED_CASES": joined,
        "HILLCLIMB_PRIORITY_CASES": joined,
    }


def run_parallel_tasks(
    items: list[Any],
    worker: Callable[[Any], Any],
    *,
    max_workers: int = 4,
) -> list[Any]:
    """Execute independent lane or ablation tasks concurrently with bounded parallelism."""
    if not items:
        return []
    workers = max(1, min(int(max_workers), len(items)))
    if workers == 1:
        return [worker(x) for x in items]
    results: list[Any] = [None] * len(items)
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        fut_to_idx = {pool.submit(worker, item): idx for idx, item in enumerate(items)}
        for fut in concurrent.futures.as_completed(fut_to_idx):
            results[fut_to_idx[fut]] = fut.result()
    return results
