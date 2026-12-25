"""SQLite persistence for the console: sessions, key/value settings + alert rules, events."""

from __future__ import annotations

import hashlib
import json
import logging
import secrets
import sqlite3
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from ..common.schema import Event

SESSION_TTL_S = 30 * 86400
SESSION_CACHE_MAX = 4096
EVENT_RETENTION_S = 30 * 86400
TOKEN_FP_KEY = "session_token_fp"  # every release writes it on its first start with a store
BENCH_TOKEN_FP_KEY = "session_bench_token_fp"

log = logging.getLogger("sparkline.console.store")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY, created REAL NOT NULL, expires REAL NOT NULL, scope TEXT NOT NULL DEFAULT 'full'
);
CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, node_id TEXT, severity TEXT NOT NULL,
  kind TEXT NOT NULL, rule_id TEXT, title TEXT NOT NULL, detail TEXT NOT NULL, metric TEXT, value REAL,
  resolved_ts REAL, acked INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS events_open_alerts ON events(kind, resolved_ts);
CREATE INDEX IF NOT EXISTS events_node_ts ON events(node_id, ts);
CREATE INDEX IF NOT EXISTS events_severity_ts ON events(severity, ts);
"""

_UPDATABLE_EVENT_COLS = frozenset({"resolved_ts", "acked"})

_EVENT_COLS = (
    "id",
    "ts",
    "node_id",
    "severity",
    "kind",
    "rule_id",
    "title",
    "detail",
    "metric",
    "value",
    "resolved_ts",
    "acked",
)


def _hash(session_id: str) -> str:
    return hashlib.sha256(session_id.encode()).hexdigest()


class Store:
    def __init__(self, path: Path | str):
        self.db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self.db.execute("PRAGMA busy_timeout=5000")
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")  # durable with WAL; FULL fsyncs every event on the loop
        self.db.executescript(_SCHEMA)
        cols = {row[1] for row in self.db.execute("PRAGMA table_info(sessions)")}
        if "scope" not in cols:
            self.db.execute("ALTER TABLE sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'")
        self._session_cache: dict[str, tuple[float, str]] = {}

    def close(self) -> None:
        self._session_cache.clear()
        self.db.close()

    # -- sessions ---------------------------------------------------------------------------------
    def _cache_session(self, id_hash: str, expires: float, scope: str) -> None:
        if id_hash in self._session_cache:
            del self._session_cache[id_hash]
        elif len(self._session_cache) >= SESSION_CACHE_MAX:
            self._session_cache.pop(next(iter(self._session_cache)))
        self._session_cache[id_hash] = (expires, scope)

    def create_session(self, scope: str = "full") -> str:
        sid = secrets.token_urlsafe(32)
        now = time.time()
        expires = now + SESSION_TTL_S
        id_hash = _hash(sid)
        self.db.execute(
            "INSERT INTO sessions (id_hash, created, expires, scope) VALUES (?,?,?,?)",
            (id_hash, now, expires, scope),
        )
        norm_scope = scope if scope in ("full", "bench") else "full"
        self._cache_session(id_hash, expires, norm_scope)
        return sid

    def session_scope(self, sid: str) -> str | None:
        id_hash = _hash(sid)
        now = time.time()
        cached = self._session_cache.get(id_hash)
        if cached is not None:
            expires, scope = cached
            if expires > now:
                return scope
            self._session_cache.pop(id_hash, None)
            return None
        row = self.db.execute("SELECT expires, scope FROM sessions WHERE id_hash=?", (id_hash,)).fetchone()
        if not row or row[0] <= now:
            return None
        scope = str(row[1]) if row[1] in ("full", "bench") else "full"
        self._cache_session(id_hash, float(row[0]), scope)
        return scope

    def session_valid(self, sid: str) -> bool:
        return self.session_scope(sid) is not None

    def delete_session(self, sid: str) -> None:
        id_hash = _hash(sid)
        self._session_cache.pop(id_hash, None)
        self.db.execute("DELETE FROM sessions WHERE id_hash=?", (id_hash,))

    def bind_sessions_to_token(self, token: str) -> bool:
        """Sessions belong to the token that issued them: when the configured token changes (a leaked token
        was replaced), every existing session is deleted. Returns True when sessions were cleared."""
        fp = hashlib.sha256(b"sparkline-session-token\0" + token.encode()).hexdigest()
        old = self.kv_get(TOKEN_FP_KEY)
        if old == fp:
            return False
        self._session_cache.clear()
        self.db.execute("DELETE FROM sessions")
        self.kv_set(TOKEN_FP_KEY, fp)
        return old is not None

    def bind_sessions_to_bench_token(self, bench_token: str) -> bool:
        """Bench-scoped sessions belong to bench_token: rotating or removing it clears bench sessions only."""
        fp = hashlib.sha256(b"sparkline-bench-token\0" + bench_token.encode()).hexdigest()
        old = self.kv_get(BENCH_TOKEN_FP_KEY)
        if old == fp:
            return False
        self._session_cache = {k: v for k, v in self._session_cache.items() if v[1] != "bench"}
        self.db.execute("DELETE FROM sessions WHERE scope='bench'")
        self.kv_set(BENCH_TOKEN_FP_KEY, fp)
        return old is not None

    # -- kv -------------------------------------------------------------------------------------
    def kv_get(self, key: str) -> Any | None:
        return self.kv_read(key, lambda value: value)

    def kv_read[T](self, key: str, parse: Callable[[Any], T]) -> T | None:
        row = self.db.execute("SELECT value FROM kv WHERE key=?", (key,)).fetchone()
        if not row:
            return None
        try:
            return parse(json.loads(row[0]))
        except json.JSONDecodeError:
            why = "it is not valid JSON"
        except ValueError:
            why = "it does not match what this console expects"
        aside = self.kv_set_aside(key)
        log.warning("Ignoring the stored %r row: %s. Kept its text as %r", key, why, aside)
        return None

    def kv_has(self, key: str) -> bool:
        return self.db.execute("SELECT 1 FROM kv WHERE key=?", (key,)).fetchone() is not None

    def kv_set_aside(self, key: str) -> str:
        # A newer console may have written this row, and the next save here overwrites it, so each distinct
        # text keeps a side row that nothing here overwrites or deletes.
        (text,) = self.db.execute("SELECT value FROM kv WHERE key=?", (key,)).fetchone()
        aside = f"{key}.unreadable.{hashlib.sha256(text.encode()).hexdigest()[:12]}"
        self.db.execute("INSERT OR IGNORE INTO kv VALUES (?,?)", (aside, text))
        return aside

    def kv_set(self, key: str, value: Any) -> None:
        self.db.execute("INSERT OR REPLACE INTO kv VALUES (?,?)", (key, json.dumps(value, allow_nan=False)))

    def kv_set_atomically(self, rows: dict[str, Any]) -> None:
        values = [(key, json.dumps(value, allow_nan=False)) for key, value in rows.items()]
        self.db.execute("BEGIN")
        try:
            self.db.executemany("INSERT OR REPLACE INTO kv VALUES (?,?)", values)
            self.db.execute("COMMIT")
        except BaseException:
            if self.db.in_transaction:  # SQLite rolls back by itself on some errors, such as SQLITE_FULL
                self.db.execute("ROLLBACK")
            raise

    # -- events -----------------------------------------------------------------------------------
    def add_event(self, ev: Event) -> Event:
        d = ev.model_dump(exclude={"id"})
        cur = self.db.execute(
            f"INSERT INTO events ({','.join(_EVENT_COLS[1:])}) VALUES ({','.join('?' * 11)})",
            [d[c] for c in _EVENT_COLS[1:]],
        )
        return ev.model_copy(update={"id": cur.lastrowid})

    def get_event(self, event_id: int) -> Event | None:
        row = self.db.execute(
            f"SELECT {','.join(_EVENT_COLS)} FROM events WHERE id=?", (event_id,)
        ).fetchone()
        return Event(**dict(zip(_EVENT_COLS, row, strict=True))) if row else None

    def update_event(self, event_id: int, **fields: Any) -> Event | None:
        if not fields:
            return self.get_event(event_id)
        unknown = set(fields) - _UPDATABLE_EVENT_COLS
        if unknown:
            raise ValueError(f"cannot update event columns: {', '.join(sorted(unknown))}")
        sets = ",".join(f"{k}=?" for k in fields)
        self.db.execute(f"UPDATE events SET {sets} WHERE id=?", [*fields.values(), event_id])
        return self.get_event(event_id)

    def list_events(
        self,
        since: float | None = None,
        limit: int = 200,
        node: str | None = None,
        severity: str | None = None,
        *,
        include_open: bool = False,
    ) -> list[Event]:
        where: list[str] = []
        args: list[object] = []
        if since is not None:
            where.append("ts >= ?")
            args.append(since)
        if node:
            where.append("node_id = ?")
            args.append(node)
        if severity:
            where.append("severity = ?")
            args.append(severity)
        select = f"SELECT {','.join(_EVENT_COLS)} FROM events"
        sql = select
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY ts DESC, id DESC LIMIT ?"
        params = [*args, limit]
        if include_open:
            # Read both sets in one SQLite snapshot. The timeline stays bounded, while a
            # still-firing alert remains visible and actionable after many newer events.
            active = " AND ".join(["kind = 'alert'", "resolved_ts IS NULL", *where])
            sql = (
                f"WITH recent AS ({sql}) SELECT * FROM recent "
                f"UNION {select} WHERE {active} ORDER BY ts DESC, id DESC"
            )
            params.extend(args)
        rows = self.db.execute(sql, params).fetchall()
        return [Event(**dict(zip(_EVENT_COLS, r, strict=True))) for r in rows]

    def clear_events(self) -> None:
        self.db.execute("DELETE FROM events")

    def prune(self) -> None:
        now = time.time()
        self.db.execute(
            "DELETE FROM events WHERE ts < ? AND (kind != 'alert' OR resolved_ts IS NOT NULL)",
            (now - EVENT_RETENTION_S,),
        )
        self.db.execute("DELETE FROM sessions WHERE expires < ?", (now,))
        self._session_cache = {k: v for k, v in self._session_cache.items() if v[0] > now}

    def open_alerts(self) -> list[Event]:
        cols = ",".join(_EVENT_COLS)
        rows = self.db.execute(
            f"SELECT {cols} FROM events WHERE kind='alert' AND resolved_ts IS NULL ORDER BY id"
        ).fetchall()
        return [Event(**dict(zip(_EVENT_COLS, r, strict=True))) for r in rows]
