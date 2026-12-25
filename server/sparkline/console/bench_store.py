"""SQLite persistence for benchmark runs and baselines (tables in the console's console.sqlite)."""

from __future__ import annotations

import json
import sqlite3
import time
from typing import Any

from ..common.schema import BenchRun
from .bench_compare import prepare_inference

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
CREATE INDEX IF NOT EXISTS bench_baselines_run ON bench_baselines(run_id);
CREATE TABLE IF NOT EXISTS bench_telemetry (
  run_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)) WITHOUT ROWID;
"""

_SUMMARY_DATA = (
    "json_set(r.data, '$.node_states', json_object(), '$.series', json((SELECT"
    " json_group_object(key, json(value)) FROM json_each(r.data, '$.series')"
    " WHERE key NOT GLOB 'telemetry.*')))"
)
# Join on the immutable run id. Old inference rows keep their original JSON and old key on disk.
_BASELINE_JOIN = " FROM bench_runs r LEFT JOIN bench_baselines b ON b.run_id = r.id"

_LEVEL_METRICS = (
    "level",
    "overlap_streams",
    "requests",
    "ok",
    "failed",
    "ttft_p95_ms",
    "decode_tok_s_p10",
    "decode_samples",
    "out_tok_s",
    "prompt_tokens_min",
    "prompt_tokens_max",
    "served_context_tokens",
)


class BenchStore:
    def __init__(self, db: sqlite3.Connection):
        self.db = db
        self.db.executescript(_SCHEMA)
        self._upgrade_inference_baselines()

    def _upgrade_inference_baselines(self) -> None:
        """Rekey only active pre-0.6 baselines, without rewriting the entire benchmark history.

        Auto-selected and explicit models can now resolve to the same key. The last selection wins.
        A legacy baseline without enough evidence remains in storage but is no longer used.
        """
        rows = self.db.execute(
            """SELECT run_id FROM bench_baselines WHERE bench_id = 'llm-inference'
               AND params_key NOT LIKE '%"@node":%' ORDER BY set_ts"""
        ).fetchall()
        for (run_id,) in rows:
            run = self.get_summary(run_id)
            if run and run.baseline_for and run.status == "succeeded":
                self.db.execute(
                    "UPDATE OR REPLACE bench_baselines SET params_key = ? WHERE run_id = ?",
                    (run.params_key, run.id),
                )

    # -- runs -------------------------------------------------------------------------------------
    def save(self, run: BenchRun) -> None:
        prepare_inference(run)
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
        self.db.execute("DELETE FROM bench_telemetry WHERE run_id=?", (run.id,))

    def save_meta(self, run: BenchRun) -> None:
        """Persist run metadata and non-telemetry series without rewriting telemetry.* blobs."""
        prepare_inference(run)
        orig_series = run.series
        try:
            run.series = {k: v for k, v in orig_series.items() if not k.startswith("telemetry.")}
            payload = run.model_dump_json(exclude={"baseline_for"})
        finally:
            run.series = orig_series
        self.db.execute(
            "INSERT OR REPLACE INTO bench_runs VALUES (?,?,?,?,?,?,?)",
            (
                run.id,
                run.bench_id,
                run.status,
                run.created_ts,
                json.dumps(run.nodes),
                run.params_key,
                payload,
            ),
        )

    def append_telemetry(self, run_id: str, seq: int, point: dict[str, Any]) -> None:
        """Append one telemetry point or chunk row for an active benchmark run."""
        self.db.execute(
            "INSERT OR REPLACE INTO bench_telemetry (run_id, seq, data) VALUES (?,?,?)",
            (run_id, seq, json.dumps(point, separators=(",", ":"))),
        )

    def save_telemetry_delta(
        self,
        run: BenchRun,
        last_flushed_len: int,
        *,
        offsets: dict[str, int] | None = None,
    ) -> int:
        """Append only newly recorded telemetry.* points for run; returns new max flushed length."""
        tele_keys = [k for k in run.series if k.startswith("telemetry.")]
        if not tele_keys:
            return last_flushed_len
        max_len = max(len(run.series[k]) for k in tele_keys)
        if offsets is not None:
            halved = any(len(run.series[k]) < offsets.get(k, 0) for k in tele_keys)
            if halved:
                self.db.execute("DELETE FROM bench_telemetry WHERE run_id=?", (run.id,))
                offsets.clear()
                chunk = {k: run.series[k] for k in tele_keys if run.series[k]}
                if chunk:
                    self.append_telemetry(run.id, 0, chunk)
                for k in tele_keys:
                    offsets[k] = len(run.series[k])
                return max_len
            delta: dict[str, list[float]] = {}
            for k in tele_keys:
                vals = run.series[k]
                prev = offsets.get(k, 0)
                if len(vals) > prev:
                    delta[k] = vals[prev:]
                    offsets[k] = len(vals)
            if not delta:
                return max_len
            row = self.db.execute(
                "SELECT COALESCE(MAX(seq), -1) + 1 FROM bench_telemetry WHERE run_id=?", (run.id,)
            ).fetchone()
            self.append_telemetry(run.id, int(row[0]), delta)
            return max_len
        if max_len < last_flushed_len:
            self.db.execute("DELETE FROM bench_telemetry WHERE run_id=?", (run.id,))
            chunk = {k: run.series[k] for k in tele_keys if run.series[k]}
            if chunk:
                self.append_telemetry(run.id, 0, chunk)
            return max_len
        delta = {
            k: vals[last_flushed_len:] for k in tele_keys if len(vals := run.series[k]) > last_flushed_len
        }
        if not delta:
            return last_flushed_len
        row = self.db.execute(
            "SELECT COALESCE(MAX(seq), -1) + 1 FROM bench_telemetry WHERE run_id=?", (run.id,)
        ).fetchone()
        self.append_telemetry(run.id, int(row[0]), delta)
        return max_len

    def _rehydrate_telemetry(self, run: BenchRun) -> BenchRun:
        rows = self.db.execute(
            "SELECT data FROM bench_telemetry WHERE run_id=? ORDER BY seq", (run.id,)
        ).fetchall()
        if not rows:
            return run
        tele: dict[str, list[float]] = {}
        for (raw,) in rows:
            chunk = json.loads(raw)
            if not isinstance(chunk, dict):
                continue
            for k, v in chunk.items():
                if isinstance(v, list):
                    tele.setdefault(k, []).extend(v)
                else:
                    tele.setdefault(k, []).append(v)
        for k, vals in tele.items():
            run.series[k] = vals
        return run

    @staticmethod
    def _load(data: str, is_baseline: bool) -> BenchRun:
        run = BenchRun.model_validate_json(data)
        prepare_inference(run)
        run.baseline_for = is_baseline and not run.metadata.get("baseline_issue")
        return run

    def get(self, run_id: str) -> BenchRun | None:
        row = self.db.execute(
            f"SELECT r.data, (b.run_id = r.id){_BASELINE_JOIN} WHERE r.id=?", (run_id,)
        ).fetchone()
        return self._rehydrate_telemetry(self._load(row[0], bool(row[1]))) if row else None

    def get_summary(self, run_id: str) -> BenchRun | None:
        """Load one run without per-node states or telemetry.* overlays (for list/compare)."""
        row = self.db.execute(
            f"SELECT {_SUMMARY_DATA}, (b.run_id = r.id){_BASELINE_JOIN} WHERE r.id=?", (run_id,)
        ).fetchone()
        return self._load(row[0], bool(row[1])) if row else None

    def inference_levels(self, run_id: str) -> dict[str, list[dict[str, Any]]]:
        """Only the measured capacity inputs. Keep timelines, prompts and completions out of compare."""
        rows = self.db.execute(
            "SELECT n.key, json_extract(n.value, '$.detail.llm.levels')"
            " FROM bench_runs r, json_each(r.data, '$.node_states') n"
            " WHERE r.id = ? AND json_type(n.value, '$.detail.llm.levels') = 'array'",
            (run_id,),
        )
        out: dict[str, list[dict[str, Any]]] = {}
        for node, encoded in rows:
            levels = json.loads(encoded)
            if not all(isinstance(level, dict) for level in levels):
                continue
            for level in levels:
                fields = {k: level[k] for k in _LEVEL_METRICS if type(level.get(k)) in (int, float)}
                source = level.get("completion_tokens_source")
                if source in ("usage", "estimate", "simulated"):
                    fields["completion_tokens_source"] = source
                prompt_source = level.get("prompt_tokens_source")
                if prompt_source in ("usage", "mixed", "estimate", "simulated"):
                    fields["prompt_tokens_source"] = prompt_source
                out.setdefault(node, []).append(fields)
        return out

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
        return [self._rehydrate_telemetry(self._load(r[0], bool(r[1]))) for r in rows]

    def count(self) -> int:
        return self.db.execute("SELECT COUNT(*) FROM bench_runs").fetchone()[0]

    def guide_runs(self) -> tuple[str | None, str | None]:
        """An eligible successful run and a saved baseline, even beyond the visible history page."""

        def eligible(source: str, order: str) -> str | None:
            rows = self.db.execute(
                f"SELECT r.id, r.bench_id FROM {source} WHERE r.status = 'succeeded' ORDER BY {order}"
            )
            for run_id, bench_id in rows:
                # Old inference rows need the same coverage check as the baseline endpoint.
                if bench_id != "llm-inference" or (
                    (run := self.get_summary(run_id)) and not run.metadata.get("baseline_issue")
                ):
                    return run_id
            return None

        return eligible("bench_runs r", "r.created_ts DESC, r.id DESC"), eligible(
            "bench_baselines b JOIN bench_runs r ON r.id = b.run_id", "b.set_ts DESC"
        )

    def delete(self, run_id: str) -> None:
        self.db.execute("DELETE FROM bench_runs WHERE id=?", (run_id,))
        self.db.execute("DELETE FROM bench_baselines WHERE run_id=?", (run_id,))
        self.db.execute("DELETE FROM bench_telemetry WHERE run_id=?", (run_id,))

    def clear(self) -> None:
        self.db.execute("DELETE FROM bench_runs")
        self.db.execute("DELETE FROM bench_baselines")
        self.db.execute("DELETE FROM bench_telemetry")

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
