"""Thread- and multi-process-safe SQLite WAL read-through I/O cassette for Hill Climb.

Eliminates repeated live HTTP/search/API/LLM latency and rate-limit jitter on Dev and Val
splits while staying strictly bypassed on sealed Holdout runs.

Usage in any Python eval harness or app code (zero external dependencies):
    from hc.cassette import Cassette  # or copy/import from .hill-climb/engine/hc/cassette.py

    cassette = Cassette()  # reads HILLCLIMB_CASSETTE_DB; no-op when unset (e.g. holdout)
    html = cassette.cached("http", url, lambda: fetch_url(url))
    data = await cassette.acached("search", query, lambda: search_api(query))
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Awaitable, Callable, TypeVar

T = TypeVar("T")

CASSETTE_ENV_VAR = "HILLCLIMB_CASSETTE_DB"
CASSETTE_FILE = "cassette.db"


def cassette_env(folder: Path, *, enabled: bool = True) -> dict[str, str | None]:
    """Return env overrides that enable HILLCLIMB_CASSETTE_DB on Dev/Val and strip it on Holdout."""
    if not enabled:
        return {CASSETTE_ENV_VAR: None}
    return {CASSETTE_ENV_VAR: str(Path(folder) / CASSETTE_FILE)}


def _hash_key(namespace: str, key: Any) -> str:
    raw_key = key if isinstance(key, str) else json.dumps(key, sort_keys=True, default=str)
    return hashlib.sha256(f"{namespace}\0{raw_key}".encode("utf-8", errors="replace")).hexdigest()


class Cassette:
    """SQLite WAL read-through cache for slow/flaky upstream I/O (HTTP, search, registries, APIs)."""

    def __init__(self, db_path: str | Path | None = None, *, enabled: bool | None = None) -> None:
        raw = db_path if db_path is not None else os.environ.get(CASSETTE_ENV_VAR, "").strip()
        self.path = Path(raw) if raw else None
        if enabled is None:
            self.enabled = self.path is not None
        else:
            self.enabled = bool(enabled and self.path is not None)
        self._lock = threading.Lock()
        if self.enabled and self.path is not None:
            self._init_db()

    def _connect(self) -> sqlite3.Connection:
        assert self.path is not None
        self.path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.path), timeout=10.0)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        return conn

    def _init_db(self) -> None:
        try:
            with self._lock, self._connect() as conn:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS cassette_entries (
                        cache_key TEXT PRIMARY KEY,
                        namespace TEXT NOT NULL,
                        raw_key TEXT NOT NULL,
                        value_json TEXT NOT NULL,
                        duration_ms REAL NOT NULL DEFAULT 0.0,
                        hit_count INTEGER NOT NULL DEFAULT 0,
                        created_at REAL NOT NULL,
                        last_hit_at REAL NOT NULL
                    )
                    """
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS cassette_stats (
                        id INTEGER PRIMARY KEY CHECK (id = 1),
                        hits INTEGER NOT NULL DEFAULT 0,
                        misses INTEGER NOT NULL DEFAULT 0,
                        ms_saved REAL NOT NULL DEFAULT 0.0
                    )
                    """
                )
                conn.execute(
                    "INSERT OR IGNORE INTO cassette_stats (id, hits, misses, ms_saved) VALUES (1, 0, 0, 0.0)"
                )
        except sqlite3.Error:
            self.enabled = False

    def get(self, namespace: str, key: Any) -> tuple[bool, Any]:
        """Return (found, value) for (namespace, key)."""
        if not self.enabled or self.path is None or not self.path.is_file():
            return False, None
        ckey = _hash_key(namespace, key)
        now = time.time()
        try:
            with self._lock, self._connect() as conn:
                row = conn.execute(
                    "SELECT value_json, duration_ms FROM cassette_entries WHERE cache_key = ?",
                    (ckey,),
                ).fetchone()
                if not row:
                    conn.execute("UPDATE cassette_stats SET misses = misses + 1 WHERE id = 1")
                    return False, None
                val = json.loads(row[0])
                dur_ms = float(row[1] or 0.0)
                conn.execute(
                    "UPDATE cassette_entries SET hit_count = hit_count + 1, last_hit_at = ? WHERE cache_key = ?",
                    (now, ckey),
                )
                conn.execute(
                    "UPDATE cassette_stats SET hits = hits + 1, ms_saved = ms_saved + ? WHERE id = 1",
                    (dur_ms,),
                )
                return True, val
        except (sqlite3.Error, ValueError):
            return False, None

    def put(self, namespace: str, key: Any, value: Any, *, duration_ms: float = 0.0) -> None:
        """Persist a JSON-serializable value into the cassette."""
        if not self.enabled or self.path is None:
            return
        ckey = _hash_key(namespace, key)
        raw_key = key if isinstance(key, str) else json.dumps(key, sort_keys=True, default=str)
        now = time.time()
        try:
            payload = json.dumps(value)
            with self._lock, self._connect() as conn:
                conn.execute(
                    """
                    INSERT OR REPLACE INTO cassette_entries
                    (cache_key, namespace, raw_key, value_json, duration_ms, hit_count, created_at, last_hit_at)
                    VALUES (?, ?, ?, ?, ?, 0, ?, ?)
                    """,
                    (ckey, str(namespace), raw_key[:500], payload, float(duration_ms), now, now),
                )
        except (sqlite3.Error, TypeError, ValueError):
            pass

    def cached(self, namespace: str, key: Any, fn: Callable[[], T]) -> T:
        """Run sync `fn()` on cache miss and store result; return cached value on hit."""
        found, val = self.get(namespace, key)
        if found:
            return val
        t0 = time.monotonic()
        res = fn()
        dur_ms = (time.monotonic() - t0) * 1000.0
        self.put(namespace, key, res, duration_ms=dur_ms)
        return res

    async def acached(self, namespace: str, key: Any, coro_fn: Callable[[], Awaitable[T]]) -> T:
        """Run async `coro_fn()` on cache miss and store result; return cached value on hit."""
        found, val = self.get(namespace, key)
        if found:
            return val
        t0 = time.monotonic()
        res = await coro_fn()
        dur_ms = (time.monotonic() - t0) * 1000.0
        self.put(namespace, key, res, duration_ms=dur_ms)
        return res


def stats(db_path: Path) -> dict[str, Any]:
    """Return summary metrics for a climb's cassette.db."""
    path = Path(db_path)
    if not path.is_file():
        return {
            "exists": False,
            "path": str(path),
            "entries": 0,
            "hits": 0,
            "misses": 0,
            "hit_rate": 0.0,
            "seconds_saved": 0.0,
            "namespaces": {},
        }
    try:
        conn = sqlite3.connect(str(path), timeout=5.0)
        try:
            entries = int(conn.execute("SELECT COUNT(*) FROM cassette_entries").fetchone()[0])
            st = conn.execute("SELECT hits, misses, ms_saved FROM cassette_stats WHERE id = 1").fetchone()
            hits, misses, ms_saved = (int(st[0]), int(st[1]), float(st[2])) if st else (0, 0, 0.0)
            ns_rows = conn.execute(
                "SELECT namespace, COUNT(*), SUM(hit_count) FROM cassette_entries GROUP BY namespace ORDER BY COUNT(*) DESC"
            ).fetchall()
            namespaces = {str(r[0]): {"entries": int(r[1]), "hits": int(r[2] or 0)} for r in ns_rows}
        finally:
            conn.close()
        total = hits + misses
        return {
            "exists": True,
            "path": str(path),
            "entries": entries,
            "hits": hits,
            "misses": misses,
            "hit_rate": round(hits / total, 3) if total > 0 else 0.0,
            "seconds_saved": round(ms_saved / 1000.0, 2),
            "namespaces": namespaces,
        }
    except sqlite3.Error:
        return {
            "exists": True,
            "path": str(path),
            "entries": 0,
            "hits": 0,
            "misses": 0,
            "hit_rate": 0.0,
            "seconds_saved": 0.0,
            "namespaces": {},
        }


def clear(db_path: Path, namespace: str | None = None) -> int:
    """Clear all entries (or one namespace) from cassette.db and return removed count."""
    path = Path(db_path)
    if not path.is_file():
        return 0
    if namespace is None:
        st = stats(path)
        for suffix in ("", "-wal", "-shm"):
            p = Path(f"{path}{suffix}")
            p.unlink(missing_ok=True)
        return int(st["entries"])
    try:
        conn = sqlite3.connect(str(path), timeout=5.0)
        try:
            cur = conn.execute("DELETE FROM cassette_entries WHERE namespace = ?", (namespace,))
            conn.commit()
            return int(cur.rowcount or 0)
        finally:
            conn.close()
    except sqlite3.Error:
        return 0
