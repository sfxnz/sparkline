"""SQLite persistence for serves (a table in the console's console.sqlite).

What runs is read from the agents, which read it from Docker. This table is what the console shows for a
serve that ended, and which nodes an unfinished one was started on.
"""

from __future__ import annotations

import sqlite3

from ..common.schema import Serve

_SCHEMA = """
CREATE TABLE IF NOT EXISTS serves (
  id TEXT PRIMARY KEY, status TEXT NOT NULL, created_ts REAL NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS serves_created ON serves(created_ts);
CREATE INDEX IF NOT EXISTS serves_status ON serves(status);
"""


class ServeStore:
    def __init__(self, db: sqlite3.Connection):
        self.db = db
        self.db.executescript(_SCHEMA)

    def save(self, serve: Serve) -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO serves VALUES (?,?,?,?)",
            (serve.id, serve.status, serve.created_ts, serve.model_dump_json()),
        )

    def get(self, serve_id: str) -> Serve | None:
        row = self.db.execute("SELECT data FROM serves WHERE id=?", (serve_id,)).fetchone()
        return Serve.model_validate_json(row[0]) if row else None

    def recent(self, limit: int) -> list[Serve]:
        rows = self.db.execute(
            "SELECT data FROM serves ORDER BY created_ts DESC, id DESC LIMIT ?", (limit,)
        ).fetchall()
        return [Serve.model_validate_json(r[0]) for r in rows]

    def unfinished(self) -> list[Serve]:
        rows = self.db.execute(
            "SELECT data FROM serves WHERE status IN ('starting','serving','stopping') ORDER BY created_ts"
        ).fetchall()
        return [Serve.model_validate_json(r[0]) for r in rows]
