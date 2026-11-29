"""SQLite persistence for benchmark runs and baselines (tables in the console's console.sqlite)."""

from __future__ import annotations

import json
import sqlite3
import time

from ..common.schema import BenchRun

_SCHEMA = """
CREATE TABLE IF NOT EXISTS bench_runs (
  id TEXT PRIMARY KEY, bench_id TEXT NOT NULL, status TEXT NOT NULL, created_ts REAL NOT NULL,
  nodes TEXT NOT NULL, params_key TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS bench_runs_created ON bench_runs(created_ts);
CREATE INDEX IF NOT EXISTS bench_runs_status ON bench_runs(status);
CREATE INDEX IF NOT EXISTS bench_runs_bench_status ON bench_runs(bench_id, status, created_ts);
CREATE TABLE IF NOT EXISTS bench_baselines (
  bench_id TEXT NOT NULL, params_key TEXT NOT NULL, run_id TEXT NOT NULL, set_ts REAL NOT NULL,
  PRIMARY KEY (bench_id, params_key));
"""

_SUMMARY_DATA = (
    "json_set(r.data, '$.node_states', json_object(), '$.series', json((SELECT"
    " json_group_object(key, json(value)) FROM json_each(r.data, '$.series')"
    " WHERE key NOT GLOB 'telemetry.*')))"
)
_BASELINE_JOIN = (
    " FROM bench_runs r"
    " LEFT JOIN bench_baselines b ON b.bench_id = r.bench_id AND b.params_key = r.params_key"
)


class BenchStore:
    def __init__(self, db: sqlite3.Connection):
        self.db = db
        self.db.executescript(_SCHEMA)

    # -- runs -------------------------------------------------------------------------------------
    def save(self, run: BenchRun) -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO bench_runs VALUES (?,?,?,?,?,?,?)",
            (
                run.id,
                run.bench_id,
                run.status,
                run.created_ts,
                json.dumps(run.nodes),
                run.params_key,
                run.model_dump_json(exclude={"baseline_for"}),
            ),
        )

    @staticmethod
    def _load(data: str, is_baseline: bool) -> BenchRun:
        run = BenchRun.model_validate_json(data)
        run.baseline_for = bool(is_baseline)
        return run

    def get(self, run_id: str) -> BenchRun | None:
        row = self.db.execute(
            f"SELECT r.data, (b.run_id = r.id){_BASELINE_JOIN} WHERE r.id=?", (run_id,)
        ).fetchone()
        return self._load(row[0], bool(row[1])) if row else None

    def get_summary(self, run_id: str) -> BenchRun | None:
        """Load one run without per-node states or telemetry.* overlays (for list/compare)."""
        row = self.db.execute(
            f"SELECT {_SUMMARY_DATA}, (b.run_id = r.id){_BASELINE_JOIN} WHERE r.id=?", (run_id,)
        ).fetchone()
        return self._load(row[0], bool(row[1])) if row else None

    def run_list(
        self,
        bench_id: str | None = None,
        node: str | None = None,
        status: str | None = None,
        limit: int = 50,
    ) -> list[BenchRun]:
        where, args = [], []
        if bench_id:
            where.append("r.bench_id = ?")
            args.append(bench_id)
        if status:
            where.append("r.status = ?")
            args.append(status)
        if node:
            where.append("EXISTS (SELECT 1 FROM json_each(r.nodes) WHERE value = ?)")
            args.append(node)
        sql = f"SELECT {_SUMMARY_DATA}, (b.run_id = r.id){_BASELINE_JOIN}"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY r.created_ts DESC, r.id DESC LIMIT ?"
        return [self._load(r[0], bool(r[1])) for r in self.db.execute(sql, [*args, limit]).fetchall()]

    def unfinished(self) -> list[BenchRun]:
        rows = self.db.execute(
            f"SELECT r.data, (b.run_id = r.id){_BASELINE_JOIN}"
            " WHERE r.status IN ('queued','running') ORDER BY r.created_ts"
        ).fetchall()
        return [self._load(r[0], bool(r[1])) for r in rows]

    def count(self) -> int:
        return self.db.execute("SELECT COUNT(*) FROM bench_runs").fetchone()[0]

    def delete(self, run_id: str) -> None:
        self.db.execute("DELETE FROM bench_runs WHERE id=?", (run_id,))
        self.db.execute("DELETE FROM bench_baselines WHERE run_id=?", (run_id,))

    def clear(self) -> None:
        self.db.execute("DELETE FROM bench_runs")
        self.db.execute("DELETE FROM bench_baselines")

    # -- baselines --------------------------------------------------------------------------------
    def baseline_id(self, bench_id: str, params_key: str) -> str | None:
        row = self.db.execute(
            "SELECT run_id FROM bench_baselines WHERE bench_id=? AND params_key=?", (bench_id, params_key)
        ).fetchone()
        return row[0] if row else None

    def set_baseline(self, bench_id: str, params_key: str, run_id: str, ts: float | None = None) -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO bench_baselines VALUES (?,?,?,?)",
            (bench_id, params_key, run_id, time.time() if ts is None else ts),
        )
