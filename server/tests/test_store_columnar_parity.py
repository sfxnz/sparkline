from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest

from sparkline.agent.sampler import Sampler
from sparkline.agent.store import (
    AGG_AVG,
    AGG_LAST,
    AGG_OR,
    AGG_SUM,
    Store,
    agg_code,
    downsample,
    downsample_columns,
)


def _write_legacy_rows(
    db_path: Path, res: int, rows: list[tuple[int, dict[str, list[float]], float]]
) -> None:
    table = f"r{res}"
    cov_table = f"{table}_covered"
    with sqlite3.connect(db_path) as conn:
        conn.executemany(
            f"INSERT OR REPLACE INTO {table} VALUES (?, ?)",
            [(ts, json.dumps(data, separators=(",", ":"))) for ts, data, _ in rows],
        )
        conn.executemany(
            f"INSERT OR REPLACE INTO {cov_table} VALUES (?, ?)",
            [(ts, cov) for ts, _, cov in rows],
        )
        conn.commit()


def _make_bucket_row(i: int, res: int) -> tuple[dict[str, list[float]], float]:
    # Partial covered_s < res on every 5th row to test weighted averages and timestamps
    covered = float(res * 0.25) if i % 5 == 0 else float(res)
    util = round(10.0 + (i * 7.3) % 85.0, 3)
    row: dict[str, list[float]] = {
        "gpu0.util": [util, round(max(0.0, util - 4.5), 3), round(min(100.0, util + 4.5), 3)],
        "mem.used": [
            3_531_036_839_936.0 + i * 4096.0,
            3_531_036_839_936.0 + i * 4096.0 - 1024.0,
            3_531_036_839_936.0 + i * 4096.0 + 1024.0,
        ],
        "gpu0.energy_j": [
            1_000_000.0 + i * 123.45,
            1_000_000.0 + i * 123.45 - 10.0,
            1_000_000.0 + i * 123.45,
        ],
        "gpu0.throttle_mask": [
            float(0x1 if i % 7 == 0 else (0x4 if i % 11 == 0 else 0)),
            0.0,
            float(0x4 if i % 11 == 0 else (0x1 if i % 7 == 0 else 0)),
        ],
        "net.eth0.errors": [float(i % 4), 0.0, float(i % 4)],
        "net.eth0.drops": [float((i * 3) % 5), 0.0, float((i * 3) % 5)],
    }
    # Intermittent metric absent on some slots to verify NaN/None handling
    if i % 3 != 0:
        row["cpu.util"] = [round(20.0 + (i * 3.1) % 60.0, 3), 15.0, 90.0]
    return row, covered


def _make_ring_samples(t_start: int, count: int) -> list[tuple[float, dict[str, float]]]:
    out: list[tuple[float, dict[str, float]]] = []
    for i in range(count):
        ts = float(t_start + i)
        flat: dict[str, float] = {
            "gpu0.util": 50.0 + (i % 20) * 1.25,
            "mem.used": 3_531_036_999_680.0 + i * 512.0,
            "gpu0.energy_j": 2_000_000.0 + i * 15.5,
            "gpu0.throttle_mask": float(0x8 if i % 13 == 0 else 0),
            "net.eth0.errors": float(1 if i % 9 == 0 else 0),
            "net.eth0.drops": float(2 if i % 17 == 0 else 0),
        }
        if i % 2 == 0:
            flat["cpu.util"] = 33.5 + (i % 10)
        out.append((ts, flat))
    return out


def _seed_paired_samplers(
    tmp_path: Path,
    now: int,
    r10_rows: list[tuple[int, dict[str, list[float]], float]],
    r60_rows: list[tuple[int, dict[str, list[float]], float]],
    ring_samples: list[tuple[float, dict[str, float]]],
) -> tuple[Sampler, Sampler]:
    col_store = Store(str(tmp_path / "col"))
    leg_store = Store(str(tmp_path / "leg"))
    # Initialize schema on legacy store before direct SQL inserts into r10/r60
    leg_store._conn()
    leg_store.close()

    for ts, data, cov in r10_rows:
        col_store.write(10, ts, data, cov)
    for ts, data, cov in r60_rows:
        col_store.write(60, ts, data, cov)
    col_store.close()
    _write_legacy_rows(Path(leg_store.path), 10, r10_rows)
    _write_legacy_rows(Path(leg_store.path), 60, r60_rows)

    col_sampler = Sampler("node-1", [], interval_ms=1000, ring_seconds=900, store=col_store)
    leg_sampler = Sampler("node-1", [], interval_ms=1000, ring_seconds=900, store=leg_store)
    for ts, flat in ring_samples:
        col_sampler.ring.add(ts, flat)
        leg_sampler.ring.add(ts, flat)
    return col_sampler, leg_sampler


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("label", "span_s", "expected_res"),
    [
        ("15m", 900, 2.0),
        ("1h", 3600, 10.0),
        ("6h", 6 * 3600, 40.0),
        ("24h", 24 * 3600, 180.0),
        ("7d", 7 * 86400, 1020.0),
        ("30d", 30 * 86400, 4320.0),
    ],
)
async def test_history_exact_parity_across_all_ranges(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, label: str, span_s: int, expected_res: float
) -> None:
    now = 1_800_000_000
    monkeypatch.setattr("sparkline.agent.sampler.time.time", lambda: float(now))
    t_from = float(now - span_s)
    t_to = float(now)

    # Ring holds last 900s (so 15m is ring-only, >=1h is mixed SQLite + ring tail)
    ring_start = now - 899
    ring_samples = _make_ring_samples(ring_start, 900)

    r10_rows: list[tuple[int, dict[str, list[float]], float]] = []
    r60_rows: list[tuple[int, dict[str, list[float]], float]] = []

    if span_s <= 6 * 3600:
        # Build >600 r10 rows with intentional gaps and partial buckets
        step = 10 if span_s <= 3600 else 30
        ts = int(t_from // 10 * 10)
        idx = 0
        while ts <= now - 10:
            # Leave a 120s gap in the middle of the window
            if abs(ts - (now - span_s // 2)) >= 60:
                data, cov = _make_bucket_row(idx, 10)
                r10_rows.append((ts, data, cov))
                idx += 1
            ts += step
    else:
        # Build >650 r60 rows across the full 24h / 7d / 30d span with multi-hour gaps + partial buckets
        n_target = 750
        stride = max(60, ((span_s // n_target) // 60) * 60)
        ts = int(t_from // 60 * 60)
        idx = 0
        gap_mid = now - span_s // 2
        gap_half = max(600, span_s // 30)
        while ts <= now - 60:
            if abs(ts - gap_mid) >= gap_half:
                data, cov = _make_bucket_row(idx, 60)
                r60_rows.append((ts, data, cov))
                idx += 1
            ts += stride

    col_sampler, leg_sampler = _seed_paired_samplers(tmp_path, now, r10_rows, r60_rows, ring_samples)
    try:
        # Verify both subset keys (including a missing key) and keys=None
        key_sets: list[list[str] | None] = [
            [
                "gpu0.util",
                "mem.used",
                "gpu0.energy_j",
                "gpu0.throttle_mask",
                "net.eth0.errors",
                "net.eth0.drops",
                "cpu.util",
                "nonexistent.metric",
            ],
            None,
        ]
        for keys in key_sets:
            col_resp = await col_sampler.history(keys=keys, t_from=t_from, t_to=t_to, points=600)
            leg_resp = await leg_sampler.history(keys=keys, t_from=t_from, t_to=t_to, points=600)
            assert col_resp.resolution_s == expected_res, f"{label}: unexpected resolution_s"
            assert col_resp == leg_resp, f"{label} (keys={keys}): columnar output diverged from legacy"
    finally:
        await col_sampler.stop()
        await leg_sampler.stop()


def test_columnar_store_avoids_legacy_json_bloat_and_preserves_precision(tmp_path: Path) -> None:
    col_store = Store(str(tmp_path / "col"))
    leg_store = Store(str(tmp_path / "leg"))
    leg_store._conn()
    leg_store.close()

    rows: list[tuple[int, dict[str, list[float]], float]] = []
    base = 1_790_000_000
    for i in range(240):
        data, cov = _make_bucket_row(i, 60)
        ts = base + i * 60
        rows.append((ts, data, cov))
        col_store.write(60, ts, data, cov)
    _write_legacy_rows(Path(leg_store.path), 60, rows)

    assert col_store.db is not None
    assert col_store.db.execute("SELECT COUNT(*) FROM r60").fetchone()[0] == 0
    assert col_store.db.execute("SELECT COUNT(*) FROM col_meta WHERE res = 60").fetchone()[0] >= 1
    assert not col_store.has_legacy_in_range(60, base, base + 240 * 60)

    ts_list, cov_list, cols = col_store.query_columns(
        60, base, base + 240 * 60, ["mem.used", "gpu0.energy_j"]
    )
    assert len(ts_list) == 240
    assert len(cov_list) == 240
    assert cols["mem.used"][0] == AGG_AVG
    assert cols["gpu0.energy_j"][0] == AGG_LAST
    # Verify exact float64 precision for large counters
    assert cols["mem.used"][1][0] == 3_531_036_839_936.0
    assert cols["mem.used"][1][-1] == 3_531_036_839_936.0 + 239 * 4096.0
    assert cols["gpu0.energy_j"][1][-1] == 1_000_000.0 + 239 * 123.45

    col_store.close()
    leg_store.close()


def test_columnar_store_overwrite_out_of_order_and_boundary_prune(tmp_path: Path) -> None:
    st = Store(str(tmp_path / "d"))
    # Out-of-order inserts within the same 10m chunk
    st.write(10, 120, {"gpu0.util": [30.0, 25.0, 35.0], "cpu.util": [10.0, 10.0, 10.0]}, 10.0)
    st.write(10, 100, {"gpu0.util": [10.0, 5.0, 15.0]}, 5.0)
    st.write(10, 110, {"gpu0.util": [20.0, 15.0, 25.0], "cpu.util": [50.0, 40.0, 60.0]}, 10.0)
    # Overwrite slot 110 dropping cpu.util
    st.write(10, 110, {"gpu0.util": [22.0, 20.0, 24.0]}, 8.0)

    rows, cov = st.query(10, 100, 120)
    assert rows == [
        (105.0, {"gpu0.util": [10.0, 5.0, 15.0]}),
        (115.0, {"gpu0.util": [22.0, 20.0, 24.0]}),
        (125.0, {"gpu0.util": [30.0, 25.0, 35.0], "cpu.util": [10.0, 10.0, 10.0]}),
    ]
    assert cov == [5.0, 8.0, 10.0]

    # Prune mid-chunk (cutoff = 115 drops 100 and 110, keeps 120)
    st.prune(now=135, retention={10: 20, 60: 1000})
    rows2, cov2 = st.query(10, 0, 1000)
    assert rows2 == [(125.0, {"gpu0.util": [30.0, 25.0, 35.0], "cpu.util": [10.0, 10.0, 10.0]})]
    assert cov2 == [10.0]
    st.close()


def test_downsample_columns_matches_downsample_all_agg_codes() -> None:
    keys = ["gpu0.util", "gpu0.energy_j", "gpu0.throttle_mask", "net.x.errors", "net.x.drops"]
    assert [agg_code(k) for k in keys] == [AGG_AVG, AGG_LAST, AGG_OR, AGG_SUM, AGG_SUM]

    rows: list[tuple[float, dict[str, list[float]]]] = []
    weights: list[float] = []
    for i in range(50):
        ts = 1000.0 + i * 10.0
        d: dict[str, list[float]] = {
            "gpu0.util": [float(i), float(i) - 1.0, float(i) + 1.0],
            "gpu0.energy_j": [5000.0 + i * 3.0, 5000.0 + i * 3.0, 5000.0 + i * 3.0],
            "gpu0.throttle_mask": [float(1 << (i % 5)), 0.0, float(1 << (i % 5))],
            "net.x.errors": [float(i % 3), 0.0, float(i % 3)],
            "net.x.drops": [float((i + 1) % 4), 0.0, float((i + 1) % 4)],
        }
        rows.append((ts, d))
        weights.append(2.5 if i % 4 == 0 else 10.0)

    ts_list = [ts for ts, _ in rows]
    columns = {
        k: (
            agg_code(k),
            [d[k][0] for _, d in rows],
            [d[k][1] for _, d in rows],
            [d[k][2] for _, d in rows],
        )
        for k in keys
    }

    leg = downsample(rows, 1000.0, 1500.0, 10, keys, 10.0, weights)
    col_ts, col_out = downsample_columns(ts_list, columns, 1000.0, 1500.0, 10, 10.0, weights)

    assert [round(t, 3) for t in col_ts] == [round(t, 3) for t, _ in leg]
    for k in keys:
        assert col_out[k][0] == [d[k][0] for _, d in leg]
        assert col_out[k][1] == [d[k][1] for _, d in leg]
        assert col_out[k][2] == [d[k][2] for _, d in leg]
